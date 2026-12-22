package httpapi

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/systemd"
)

type statusManager struct {
	systemd.Manager
	err error
}

func (m *statusManager) GetUnitProperties(context.Context, string) (systemd.UnitProperties, error) {
	return systemd.UnitProperties{ActiveState: "active"}, m.err
}
func TestInstancesDisconnectedAndRecovered(t *testing.T) {
	a, _, _, _ := managedAPI(t)
	m := &statusManager{}
	a.Instances = instance.NewService(instance.Deps{Store: a.Store, Manager: m})
	call := apiSession(t, a, auth.Local)
	for _, tc := range []struct {
		err           error
		state, reason string
	}{{fmt.Errorf("%w: Bearer private-value", systemd.ErrDisconnected), "disconnected", "正在重连"}, {errors.New("服务不存在"), "unavailable", "服务不存在"}, {nil, "running", ""}} {
		m.err = tc.err
		items := call("GET", "/api/instances", nil, 200)["instances"].([]any)
		status := items[0].(object)["status"].(object)
		reason := status["Reason"].(string)
		if status["State"] != tc.state || !strings.Contains(reason, tc.reason) || strings.Contains(reason, "private-value") || tc.err == nil && reason != "" {
			t.Fatal(status)
		}
	}
}
