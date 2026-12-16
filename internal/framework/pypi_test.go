package framework

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"local-llm-monitor/internal/hostprobe"
)

// 用内存连接运行 httptest.Server，测试无需本机监听端口。
type pipeListener struct {
	once        sync.Once
	connections chan net.Conn
	closed      chan struct{}
}

func (l *pipeListener) Addr() net.Addr { return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 8080} }
func (l *pipeListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.connections:
		return c, nil
	case <-l.closed:
		return nil, net.ErrClosed
	}
}
func (l *pipeListener) Close() error { l.once.Do(func() { close(l.closed) }); return nil }
func (l *pipeListener) dial(ctx context.Context, _, _ string) (net.Conn, error) {
	c, s := net.Pipe()
	select {
	case l.connections <- s:
		return c, nil
	case <-ctx.Done():
		c.Close()
		s.Close()
		return nil, ctx.Err()
	}
}

func pythonDownloader(t *testing.T, handler http.HandlerFunc) *Downloader {
	t.Helper()
	d := testDownloader(t)
	d.PythonPath = canonicalTemp(t) + "/python3"
	if err := os.WriteFile(d.PythonPath, []byte("#!/bin/sh\necho 'Python 3.12.4'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	d.Host = releaseHost{Ready: true, GPUs: []hostprobe.GPUInfo{{Vendor: "NVIDIA", DriverVersion: "570.124.06"}}}
	l := &pipeListener{connections: make(chan net.Conn), closed: make(chan struct{})}
	server := &httptest.Server{Listener: l, Config: &http.Server{Handler: handler}}
	server.Start()
	t.Cleanup(server.Close)
	d.PyPIBaseURL = server.URL + "/simple"
	d.HTTPClient = server.Client()
	d.HTTPClient.Transport.(*http.Transport).DialContext = l.dial
	return d
}

func TestPythonReleases(t *testing.T) {
	var calls atomic.Int32
	d := pythonDownloader(t, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("Accept") != "application/vnd.pypi.simple.v1+json" {
			t.Error(r.Header)
		}
		switch r.URL.Path {
		case "/simple/vllm/":
			fmt.Fprint(w, `{"files":[
   {"filename":"vllm-0.12.0+cu130-cp38-abi3-manylinux_2_28_x86_64.whl"},
   {"filename":"vllm-0.11.0+cu128-cp38-abi3-manylinux_2_28_x86_64.whl","requires-python":">=3.10,<3.13"},
   {"filename":"vllm-0.9.0-cp311-cp311-linux_x86_64.whl"},
   {"filename":"vllm-0.8.0-py3-none-any.whl","requires-python":">=3.13"},
   {"filename":"vllm-0.7.0-cp312-cp312-linux_aarch64.whl"},
   {"filename":"vllm-0.6.0.tar.gz"},
   {"filename":"vllm-0.5.0-py3-none-any.whl","requires-python":"~=3.11.1"},
   {"filename":"vllm-0.4.0-cp39-abi3-manylinux_2_28_x86_64.whl","requires-python":"!=3.12.*"},
   {"filename":"vllm-0.13.0rc1-py3-none-any.whl"},{"filename":"vllm-0.14-py3-none-any.whl","yanked":"broken"}]}`)
		case "/simple/sglang-kt/":
			fmt.Fprint(w, `{"files":[{"filename":"sglang_kt-0.7.2-py3-none-any.whl"},{"filename":"sglang_kt-0.7.3-py3-none-any.whl"}]}`)
		case "/simple/kt-kernel/":
			fmt.Fprint(w, `{"files":[{"filename":"kt_kernel-0.7.2-cp312-cp312-linux_x86_64.whl"}]}`)
		default:
			t.Error(r.URL.Path)
		}
	})
	ctx := t.Context()
	for i := range 3 {
		result, err := d.ReleasesFor(ctx, "vllm", i == 2)
		if err != nil || result.Cached != (i == 1) || len(result.Releases) != 8 || result.Framework != "vllm" || len(result.IndexPresets) < 2 {
			t.Fatal(result, err)
		}
		for n, v := range result.Releases {
			if v.Installable != (n == 1) || v.Recommended != v.Installable || !v.Installable && v.UnavailableReason == "" || n == 0 && !strings.Contains(v.UnavailableReason, "CUDA 13") || n == 1 && v.Tag != "0.11.0+cu128" {
				t.Fatal(n, v)
			}
		}
	}
	k, err := d.ReleasesFor(ctx, "ktransformers", false)
	if err != nil || calls.Load() != 4 || len(k.Releases) == 0 {
		t.Fatal(k, err)
	}
	var found bool
	for _, v := range k.Releases {
		if v.Installable {
			found = true
			if v.Tag != "0.7.2" || v.Components["sglang-kt"] != "0.7.2" || v.Components["kt-kernel"] != "0.7.2" {
				t.Fatal(v)
			}
		}
	}
	if !found {
		t.Fatal(k)
	}
}
