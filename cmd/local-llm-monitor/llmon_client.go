package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"

	"golang.org/x/sys/unix"
	"local-llm-monitor/internal/platform"
)

type cliError struct {
	code    int
	message string
}

func (e cliError) Error() string { return e.message }

func terminal(f *os.File) bool {
	_, err := unix.IoctlGetWinsize(int(f.Fd()), unix.TIOCGWINSZ)
	return err == nil
}

var dialUnix = new(net.Dialer).DialContext
var errCanceled = errors.New("已取消")

func dialControl(ctx context.Context, _, _ string) (net.Conn, error) {
	p, err := platform.ResolvePaths()
	if err != nil {
		return nil, err
	}
	conn, err := dialUnix(ctx, "unix", p.ControlSocketPath)
	if err != nil {
		return nil, err
	}
	// 和旧控制命令一样，在传送请求前确认服务由当前用户运行。
	raw, err := conn.(*net.UnixConn).SyscallConn()
	var sameUser bool
	if err == nil {
		err = raw.Control(func(fd uintptr) { sameUser = controlPeer(int(fd)) })
	}
	if err != nil || !sameUser {
		conn.Close()
		return nil, errors.New("控制服务属主不符")
	}
	return conn, nil
}

type record map[string]any
type response struct {
	record
	raw json.RawMessage
}

func (r response) writeJSON() error {
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	return enc.Encode(r.raw)
}

func (c *cli) call(method, path string, body record) (response, error) {
	var r response
	var data []byte
	if body != nil {
		data, _ = json.Marshal(body)
	}
	path = strings.Replace(path, "{id}", url.PathEscape(c.id), 1)
	req, err := http.NewRequestWithContext(c.ctx, method, "http://ctl"+path, bytes.NewReader(data))
	if err != nil {
		return r, cliError{2, "请求路径无效，请核对命令参数"}
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := c.tr.RoundTrip(req)
	if err != nil {
		if c.ctx.Err() == context.Canceled {
			return r, errCanceled
		}
		return r, cliError{5, "连不上 local-llm-monitor，请先运行 systemctl --user start local-llm-monitor"}
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNoContent {
		return r, nil
	}
	r.raw, err = io.ReadAll(res.Body)
	if c.ctx.Err() == context.Canceled {
		return r, errCanceled
	}
	if err != nil || json.Unmarshal(r.raw, &r.record) != nil {
		return r, errors.New("读不到管理 API 返回的结果")
	}
	if res.StatusCode >= 400 {
		if c.op == "instance create" && res.StatusCode == 409 && r.str("code") == "resource_changed" {
			return r, cliError{4, r.str("error") + "\n确认没问题就加 --ignore-resource-warning 再运行一次"}
		}
		if c.op == "instance set" && res.StatusCode == 409 && r.str("code") == "revision_conflict" {
			return r, cliError{4, "配置刚被别处改过，请重新运行"}
		}
		code := map[int]int{400: 2, 401: 3, 403: 3, 409: 4, 503: 5}[res.StatusCode]
		return r, cliError{max(1, code), r.str("error")}
	}
	return r, nil
}

func (c *cli) get(path string) (response, error) { return c.call("GET", path, nil) }

func query(path string, printResult func(record)) func(*cli) error {
	return func(c *cli) error { return c.request("GET", path, nil, printResult) }
}

func (c *cli) request(method, path string, body record, printResult func(record)) error {
	r, err := c.call(method, path, body)
	if err != nil {
		return err
	}
	return c.output(r, printResult)
}

func (c *cli) output(r response, printResult func(record)) error {
	if c.json {
		return r.writeJSON()
	}
	printResult(r.record)
	return nil
}

func (c *cli) readStdin(read func(*os.File) error) error {
	done := make(chan error, 1)
	go func(in *os.File) { done <- read(in) }(os.Stdin)
	select {
	case <-c.ctx.Done():
		return errCanceled
	case err := <-done:
		return err
	}
}

func (c *cli) confirm(message string) error {
	if c.yes {
		return nil
	}
	fmt.Fprint(os.Stderr, message, "继续吗？[y/N] ")
	var answer string
	err := c.readStdin(func(in *os.File) error {
		_, err := fmt.Fscanln(in, &answer)
		return err
	})
	if err != nil || !strings.EqualFold(answer, "y") && !strings.EqualFold(answer, "yes") {
		return errCanceled
	}
	return nil
}

func configureAPI(c *cli) error {
	config := record{"enabled": true, "port": c.port, "addresses": c.addresses}
	if c.op == "api disable" {
		r, err := c.get(settingsPath)
		if err != nil {
			return err
		}
		config = r.child("config")
		config["enabled"] = false
	}
	r, err := c.call("PUT", settingsPath, record{"config": config})
	if err == nil {
		printSettings(r.record)
	}
	return err
}

func createKey(c *cli) error {
	r, err := c.call("POST", settingsPath+"/keys", record{"name": c.name, "scope": c.scope, "domains": append([]string{}, c.domains...)})
	if err != nil {
		return err
	}
	fmt.Fprintln(os.Stderr, "这把密钥只显示这一次")
	_, err = fmt.Println(r.str("secret"))
	return err
}

func revokeKey(c *cli) error {
	r, err := c.get(settingsPath)
	if err != nil {
		return err
	}
	var key record
	for _, k := range r.rows("keys") {
		if k["id"] == c.id || k["name"] == c.id {
			if key != nil {
				return cliError{4, "编号和名字指向不同的管理密钥，请核对 llmon api key ls 的结果"}
			}
			key = k
		}
	}
	if key == nil {
		return errors.New("找不到这把管理密钥")
	}
	if err := c.confirm(fmt.Sprintf("吊销管理密钥「%s」后，使用它的程序将不能再调用管理 API。", key["name"])); err != nil {
		return err
	}
	_, err = c.call("DELETE", settingsPath+"/keys/"+url.PathEscape(key.str("id")), nil)
	if err == nil {
		fmt.Printf("已吊销管理密钥「%s」\n", key["name"])
	}
	return err
}

func waitTask(c *cli) error {
	return c.track(c.get("/api/v1/tasks/{id}"))
}

func (c *cli) track(r response, err error) error {
	previous := ""
	for err == nil && !c.noWait && slices.Contains([]string{"queued", "running", "rolling_back"}, r.str("state")) {
		c.id = r.str("id")
		progress := taskState(r.record) + " " + r.str("step")
		if total, _ := r.record["total_bytes"].(float64); c.op != "task wait" && total > 0 {
			progress += " " + r.cell("done_bytes") + " / " + r.cell("total_bytes")
		}
		if progress != previous {
			fmt.Fprintln(os.Stderr, progress)
			previous = progress
		}
		select {
		case <-c.ctx.Done():
			err = c.ctx.Err()
		case <-time.After(time.Second):
			r, err = c.get("/api/v1/tasks/{id}")
		}
	}
	if err != nil {
		if c.ctx.Err() == context.Canceled && (previous != "" || c.op == "task wait") {
			return fmt.Errorf("已停止等待，未取消任务。继续查看请运行 llmon task show %s", c.id)
		}
		return err
	}
	if err := c.output(r, printTask); err != nil {
		return err
	}
	if !c.noWait && r.str("state") != "done" {
		return errors.New("任务未完成：" + taskState(r.record) + " " + r.str("error"))
	}
	return nil
}
