package takeover

import (
	"bytes"
	"cmp"
	"context"
	"encoding/base64"
	"errors"
	"image"
	"image/png"
	"math"
	"strconv"
	"time"

	"local-llm-monitor/internal/instance"
)

func poll(ctx context.Context, f func() (bool, error)) error {
	for ctx.Err() == nil {
		if ready, err := f(); err != nil || ready {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(200 * time.Millisecond):
		}
	}
	return ctx.Err()
}

func (o *operation) config(name string) instance.InstanceConfig {
	if o.Direction == "restore" && name == o.TargetUnit {
		return o.original
	}
	return o.i.Config
}

func (o *operation) owns(ctx context.Context, name string) bool {
	c := o.config(name)
	p, err := o.Manager.GetUnitProperties(ctx, name)
	return err == nil && p.ActiveState == "active" && p.MainPID != 0 && p.SubState != "dead" &&
		VerifyPortOwnedByCgroup(o.proc(), o.groups(), c.ListenHost, c.ListenPort, p.ControlGroup) == nil
}

func (o *operation) timeout() time.Duration {
	return time.Duration(cmp.Or(o.i.Config.RestartPolicy.HealthTimeoutSec, 180)) * time.Second
}

func (o *operation) probe(ctx context.Context, name string, rollback bool) error {
	c := o.config(name)
	prefix := ""
	if rollback {
		prefix = "rollback_"
	}
	if err := o.step(ctx, prefix+"ownership"); err != nil {
		return err
	}
	ready, cancel := context.WithTimeout(ctx, o.timeout())
	defer cancel()
	if err := poll(ready, func() (bool, error) { return o.owns(ready, name), nil }); err != nil {
		return err
	}
	if err := o.step(ctx, prefix+"health"); err != nil {
		return err
	}
	if err := poll(ready, func() (bool, error) {
		r, e := o.request(ready, c.ListenHost, c.ListenPort, "/health", "", nil)
		if e != nil {
			return false, nil
		}
		r.Body.Close()
		return r.StatusCode == 200, nil
	}); err != nil {
		return err
	}
	if name == o.i.UnitName {
		if err := o.step(ctx, prefix+"cmdline"); err != nil {
			return err
		}
		p, err := o.Manager.GetUnitProperties(ctx, name)
		if err != nil {
			return err
		}
		if err = o.Instances.CompareRuntimeCmdline(ctx, o.i, p.MainPID); err != nil {
			return err
		}
	}
	if c.APIKeyFile != "" {
		if err := o.smoke(ctx, name, prefix+"auth"); err != nil {
			return err
		}
	}
	if err := o.smoke(ctx, name, prefix+"text"); err != nil {
		return err
	}
	if !rollback && len(c.CompanionPaths) > 0 {
		return o.smoke(ctx, name, "image")
	}
	return nil
}

func (o *operation) smoke(ctx context.Context, name, step string) error {
	if err := o.step(ctx, step); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	c := o.config(name)
	var content any = "Hi"
	if step == "image" {
		tokens, _ := strconv.Atoi(value(c.Args, "--image-min-tokens"))
		side := max(224, 28*int(math.Ceil(math.Sqrt(float64(tokens)))))
		if side > 8192 {
			return errors.New("测试图片超过尺寸上限")
		}
		var b bytes.Buffer
		if err := png.Encode(&b, image.NewGray(image.Rect(0, 0, side, side))); err != nil {
			return err
		}
		content = []any{
			map[string]string{"type": "text", "text": "Hi"},
			map[string]any{"type": "image_url", "image_url": map[string]string{"url": "data:image/png;base64," + base64.StdEncoding.EncodeToString(b.Bytes())}},
		}
	}
	body := encoded(map[string]any{"model": cmp.Or(value(c.Args, "--alias"), c.ModelPath), "max_tokens": 1, "messages": []any{map[string]any{"role": "user", "content": content}}})
	auth := step == "auth" || step == "rollback_auth"
	key := ""
	if !auth && c.APIKeyFile != "" {
		var err error
		key, err = readKey(c.APIKeyFile)
		if err != nil {
			return err
		}
	}
	if !o.owns(ctx, name) {
		return errors.New("监听归属已变化")
	}
	r, err := o.request(ctx, c.ListenHost, c.ListenPort, "/v1/chat/completions", key, bytes.NewBufferString(body))
	if err != nil {
		return errors.New("冒烟请求失败")
	}
	defer r.Body.Close()
	if auth && (r.StatusCode == 401 || r.StatusCode == 403) || !auth && r.StatusCode == 200 {
		return nil
	}
	return errors.New("推理或鉴权检查未通过")
}
