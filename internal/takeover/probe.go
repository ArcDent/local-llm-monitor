package takeover

import (
	"bytes"
	"cmp"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"image"
	"image/png"
	"math"
	"strconv"
	"time"

	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/systemd"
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

func probeOnce(ctx context.Context, f func() (bool, error)) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	ready, err := f()
	if err == nil && !ready {
		return errors.New("服务未就绪")
	}
	return err
}

func (o *operation) config(name string) instance.InstanceConfig {
	if o.Direction == "restore" && name == o.TargetUnit {
		return o.original
	}
	return o.i.Config
}

var errUnitQuery = errors.New("无法核对服务状态")

func (o *operation) unitProperties(ctx context.Context, name string) (systemd.UnitProperties, error) {
	p, err := o.Manager.GetUnitProperties(ctx, name)
	if err != nil {
		return p, fmt.Errorf("%w %s：%w", errUnitQuery, name, err)
	}
	return p, nil
}

func (o *operation) owns(ctx context.Context, name string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, checkTimeout)
	defer cancel()
	c := o.config(name)
	p, err := o.unitProperties(ctx, name)
	if err != nil {
		return false, err
	}
	if p.ActiveState != "active" || p.MainPID == 0 || p.SubState == "dead" {
		return false, nil
	}
	if err := VerifyPortOwnedByCgroup(o.proc(), o.groups(), c.ListenHost, c.ListenPort, p.ControlGroup); err != nil {
		return false, fmt.Errorf("%w %s：%w", errUnitQuery, name, err)
	}
	return true, nil
}

func (o *operation) timeout() time.Duration {
	seconds := cmp.Or(o.i.Config.RestartPolicy.HealthTimeoutSec, 180)
	return time.Duration(min(max(seconds, 1), int(maxPhaseTimeout/time.Second))) * time.Second
}

func (o *operation) probe(ctx context.Context, name string, rollback bool) error {
	ready, cancel := context.WithTimeout(ctx, o.timeout())
	defer cancel()
	return o.probeUntil(ctx, ready, name, rollback)
}

func (o *operation) probeUntil(ctx, ready context.Context, name string, rollback bool) error {
	c := o.config(name)
	prefix := ""
	if rollback {
		prefix = "rollback_"
	}
	// 启动作业在收尾期成功时，归属核对与探活各做一次，不重开轮询窗口。
	singleShot := ready.Err() == context.DeadlineExceeded && ctx.Err() == nil
	runCheck := poll
	if singleShot {
		runCheck = probeOnce
		var cancel context.CancelFunc
		ready, cancel = context.WithTimeout(ctx, checkTimeout)
		defer cancel()
	}
	if err := o.step(ready, prefix+"ownership"); err != nil {
		return err
	}
	if err := runCheck(ready, func() (bool, error) {
		owned, err := o.owns(ready, name)
		if o.recovering || singleShot {
			return owned, err
		}
		return owned, nil
	}); err != nil {
		return err
	}
	if err := o.step(ready, prefix+"health"); err != nil {
		return err
	}
	health := ready
	if singleShot {
		var cancel context.CancelFunc
		health, cancel = context.WithTimeout(ctx, finalHealthTimeout)
		defer cancel()
	}
	if err := runCheck(health, func() (bool, error) {
		r, e := o.request(health, c.ListenHost, c.ListenPort, "/health", "", nil)
		if e != nil {
			return false, nil
		}
		r.Body.Close()
		return r.StatusCode == 200, nil
	}); err != nil {
		return err
	}
	if name == o.i.UnitName {
		check, cancel := context.WithTimeout(ctx, checkTimeout)
		defer cancel()
		if err := o.step(check, prefix+"cmdline"); err != nil {
			return err
		}
		p, err := o.unitProperties(check, name)
		if err != nil {
			return err
		}
		if err = o.Instances.CompareRuntimeCmdline(check, o.i, p.MainPID); err != nil {
			if o.recovering && errors.Is(err, instance.ErrCmdlineVerifyUnavailable) {
				return fmt.Errorf("%w %s：%w", errUnitQuery, name, err)
			}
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
	ctx, cancel := context.WithTimeout(ctx, smokeTimeout)
	defer cancel()
	if err := o.step(ctx, step); err != nil {
		return err
	}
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
	owned, err := o.owns(ctx, name)
	if err != nil {
		return err
	}
	if !owned {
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
