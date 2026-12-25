package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"slices"
	"strings"
)

func (c *cli) createBody() (record, error) {
	var data []byte
	var err error
	if c.file == "-" {
		err = c.readStdin(func(in *os.File) error {
			var readErr error
			data, readErr = io.ReadAll(in)
			return readErr
		})
		if err == errCanceled {
			return nil, err
		}
	} else {
		data, err = os.ReadFile(c.file)
	}
	if err != nil {
		return nil, fmt.Errorf("无法读取 %s，请检查文件路径和读取权限", c.file)
	}
	var body record
	if err := json.Unmarshal(data, &body); err != nil || body == nil {
		var offset int64
		switch e := err.(type) {
		case *json.SyntaxError:
			offset = e.Offset
		case *json.UnmarshalTypeError:
			offset = e.Offset
		}
		return nil, cliError{2, fmt.Sprintf("读不懂 %s 第 %d 行，请检查 JSON 对象格式", c.file, 1+bytes.Count(data[:offset], []byte{'\n'}))}
	}
	if _, ok := body["config"]; !ok {
		c.id = body.str("name")
		body = record{"config": body}
	} else {
		c.id = body.child("config").str("name")
	}
	if c.ignoreResourceWarning {
		body["ignore_resource_warning"] = true
	}
	if _, ok := body["model_ids"].([]any); len(c.add) > 0 && (ok || body["model_ids"] == nil) {
		body["model_ids"] = c.changedList(body, "model_ids")
	}
	return body, nil
}

func assignment(key string, changes *[]record) func(string) error {
	seen := map[string]record{}
	return func(pair string) error {
		name, value, ok := strings.Cut(pair, "=")
		if !ok || name == "" {
			return fmt.Errorf("请填写参数=值")
		}
		if item := seen[name]; key == "key" && item != nil {
			item["value"] = value
		} else {
			item := record{key: name, "value": value}
			seen[name] = item
			*changes = append(*changes, item)
		}
		return nil
	}
}

func (c *cli) prepareArgs(version string) error {
	r, err := c.get("/api/v1/frameworks/" + url.PathEscape(version))
	if err != nil {
		return err
	}
	params := map[string]record{}
	for _, p := range r.rows("params") {
		params[p.str("flag")] = p
		aliases, _ := p["aliases"].([]any)
		for _, alias := range aliases {
			params[alias.(string)] = p
		}
	}
	seen := map[string]record{}
	args := c.args[:0]
	for _, item := range c.args {
		name := item.str("flag")
		p := params[name]
		if p["type"] == "bool" && item["value"] == "true" {
			item["value"] = ""
		}
		if first := seen[name]; p["multiple"] == true && first != nil {
			values, ok := first["values"].([]string)
			if !ok {
				values = []string{first.str("value")}
				delete(first, "value")
			}
			first["values"] = append(values, item.str("value"))
		} else {
			seen[name] = item
			args = append(args, item)
		}
	}
	c.args = args
	return nil
}

// 接口整组替换列表，没改的项连同隐藏值按原顺序送回去。
func (c *cli) updateList(cfg record, list, key string, changes []record, remove []string) {
	if len(changes)+len(remove) == 0 {
		return
	}
	for _, item := range changes {
		remove = append(remove, item.str(key))
	}
	old := slices.DeleteFunc(cfg.rows(list), func(row record) bool { return slices.Contains(remove, row.str(key)) })
	c.patch[list] = append(old, changes...)
}

func (c *cli) changedList(r record, key string) []any {
	items, _ := r[key].([]any)
	items = slices.DeleteFunc(slices.Clone(items), func(v any) bool { s, _ := v.(string); return slices.Contains(c.remove, s) })
	for _, v := range c.add {
		items = append(items, v)
	}
	return items
}

func editList(c *cli) error {
	path, key, title := instancePath, "model_ids", "模型标识"
	if c.op == "model dirs" {
		path, key, title = "/api/v1/models/dirs", "dirs", "模型目录"
	}
	printList := func(r record) { details(r, title, key) }
	if len(c.add)+len(c.remove) == 0 {
		return c.request("GET", path, nil, printList)
	}
	r, err := c.get(path)
	if err != nil {
		return err
	}
	body := record{key: c.changedList(r.record, key)}
	message := fmt.Sprintf("%s 的模型标识将改为 %v。移除或换走标识后，调用方不能再用它访问原生产实例。", r.label(), body[key])
	if c.op == "model dirs" {
		body["base_revision"] = r.str("revision")
		message = fmt.Sprintf("将不再扫描 %v，不删除模型权重。", c.remove)
	} else {
		path += "/model-ids"
		body["base_model_ids"] = r.record[key]
	}
	if c.move {
		entry, err := c.get("/api/v1/forward")
		if err != nil {
			return err
		}
		move := record{}
		for _, m := range entry.rows("models") {
			for _, id := range c.add {
				if m["instance_id"] != r.record["id"] && strings.EqualFold(id, m.str("model_id")) {
					move[id] = m["instance_id"]
					message += fmt.Sprintf("模型标识 %s 将从 %s 换给 %s。", id, m.str("instance_name"), r.label())
				}
			}
		}
		body["move"] = move
	}
	if c.move || len(c.remove) > 0 {
		if err := c.confirm(message); err != nil {
			return err
		}
	}
	return c.request("PUT", path, body, printList)
}

func editInstance(c *cli) error {
	var r response
	var before record
	var err error
	if c.op == "instance delete" || c.op == "instance rollback" || c.op == "instance change-port" && !c.noStart {
		r, err = c.get(instancePath)
		if err != nil {
			return err
		}
		before = r.record
	}
	switch c.op {
	case "instance set":
		r, err = c.get(instancePath + "/config")
		if err != nil {
			return err
		}
		args := r.child("config").rows("args")
		for _, flag := range c.unset {
			if !slices.ContainsFunc(args, func(a record) bool { return a["flag"] == flag }) {
				return cliError{2, "配置里没有 " + flag}
			}
		}
		if len(c.args) != 0 {
			if err := c.prepareArgs(r.child("config").str("framework_version_id")); err != nil {
				return err
			}
		}
		c.updateList(r.child("config"), "args", "flag", c.args, c.unset)
		c.updateList(r.child("config"), "env", "key", c.env, nil)
		r, err = c.call("PATCH", instancePath+"/config", record{"base_revision_id": r.str("base_revision_id"), "config": c.patch})
		if err == nil && c.restart {
			r, err = c.postInstance(instancePath+"/restart", record{"invocation_id": r.str("invocation_id"), "base_revision_id": r.str("current_revision_id")}, r.record, true)
		}
	case "instance create":
		body, e := c.createBody()
		if e != nil {
			return e
		}
		r, err = c.postInstance("/api/v1/instances", body, nil, !c.noWait)
	case "instance rename":
		r, err = c.call("PUT", instancePath+"/display-name", record{"display_name": c.name})
	case "instance change-port":
		r, err = c.postInstance(instancePath+"/change-port", record{"start": !c.noStart}, before, !c.noStart)
	case "instance delete", "instance rollback":
		base := r.str("current_revision_id")
		if c.op == "instance delete" {
			if err := c.confirm("将停止并删除生产实例 " + r.label() + "，中断请求并释放模型标识，不删除模型权重。"); err != nil {
				return err
			}
			_, err = c.call("DELETE", instancePath+"?base_revision_id="+url.QueryEscape(base), nil)
			if err == nil && !c.json {
				fmt.Println("已删除生产实例", r.label())
			}
			return err
		}
		body := record{"base_revision_id": base}
		message := "将把 " + r.label() + " 的配置回滚到修订 " + c.to + "，只保存，不重启。"
		if c.last {
			body["last_healthy"] = true
			message = "将把 " + r.label() + " 回滚到上次启动成功的修订并重启，正在处理的请求会中断。"
		} else {
			revs, err := c.get(instancePath + "/revisions")
			if err != nil {
				return err
			}
			items := revs.rows("revisions")
			i := slices.IndexFunc(items, func(rev record) bool { return rev.cell("number") == c.to || rev["id"] == c.to })
			if i < 0 {
				return fmt.Errorf("没有修订 %s，请运行 llmon instance revisions %s 查看", c.to, c.id)
			}
			body["revision_id"] = items[i]["id"]
		}
		if err := c.confirm(message); err != nil {
			return err
		}
		r, err = c.postInstance(instancePath+"/rollback", body, before, c.last)
	}
	if err != nil {
		return err
	}
	return c.output(r, func(r record) {
		r["label"] = r.label()
		details(r, "名称 状态 直连地址 配置修订 等待重启生效", "label state address revision revision_pending")
	})
}
