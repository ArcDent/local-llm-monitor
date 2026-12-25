package api

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

type pipeListener struct {
	oneConn
	incoming chan net.Conn
}

func (p *pipeListener) Accept() (net.Conn, error) {
	select {
	case c := <-p.incoming:
		return pipeConn{c}, nil
	case <-p.ctx.Done():
		return nil, net.ErrClosed
	}
}

func servePipes(t *testing.T, s *Server) (*listener, func() net.Conn) {
	ctx, cancel := context.WithCancel(t.Context())
	p := &pipeListener{oneConn{ctx: ctx, cancel: cancel}, make(chan net.Conn)}
	srv := &http.Server{Handler: s.handler(address)}
	l := &listener{ln: p, device: candidate{Kind: "local"}, srv: srv}
	s.serve(l)
	t.Cleanup(func() { srv.Close(); cancel() })
	return l, func() net.Conn {
		t.Helper()
		server, client := net.Pipe()
		t.Cleanup(func() { client.Close() })
		check(t, client.SetDeadline(time.Now().Add(3*time.Second)))
		select {
		case p.incoming <- server:
		case <-time.After(time.Second):
			t.Fatal("慢连接卡住了监听")
		}
		return client
	}
}
func encrypted(t *testing.T, raw net.Conn) *tls.Conn {
	c := tls.Client(raw, &tls.Config{InsecureSkipVerify: true, NextProtos: []string{"h2", "http/1.1"}})
	check(t, c.Handshake())
	if state := c.ConnectionState(); state.Version != tls.VersionTLS13 || state.NegotiatedProtocol != "http/1.1" {
		t.Fatal("TLS 版本或 HTTP 协议不对")
	}
	return c
}
func exchange(t *testing.T, c net.Conn, method, path, body, token string) object {
	t.Helper()
	req := httptest.NewRequest(method, "http://"+address+"/api/v1/"+path, strings.NewReader(body))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	check(t, req.Write(c))
	resp, err := http.ReadResponse(bufio.NewReader(c), req)
	check(t, err)
	defer resp.Body.Close()
	var out object
	check(t, json.NewDecoder(resp.Body).Decode(&out))
	if resp.StatusCode != 200 {
		t.Fatal(resp.StatusCode, out["code"])
	}
	return out
}

func TestMixedListener(t *testing.T) {
	s, _ := fixture(t)
	token, _ := issue(t, s, "脚本", "read")
	l, dial := servePipes(t, s)
	idle := dial()
	for _, b := range []byte{0x16, 'G'} {
		c := dial()
		defer c.Close()
		_, err := c.Write([]byte{b})
		check(t, err)
	}
	a, b := dial(), dial()
	plain := exchange(t, a, "GET", "info", "", token)
	secure := exchange(t, encrypted(t, b), "GET", "info", "", token)
	if !reflect.DeepEqual(plain, secure) {
		t.Fatal("同一监听的明文和加密响应不一致")
	}
	check(t, a.Close())
	check(t, b.Close())
	old := tls.Client(dial(), &tls.Config{InsecureSkipVerify: true, MaxVersion: tls.VersionTLS12})
	if old.Handshake() == nil {
		t.Fatal("接受了 TLS 1.2")
	}
	check(t, l.srv.Close())
	if _, err := idle.Read(make([]byte, 1)); err != io.EOF {
		t.Fatal("关闭监听没有关闭等待首字节的连接", err)
	}
}

func TestFirstByteLimitAndShutdown(t *testing.T) {
	s, _ := fixture(t)
	token, _ := issue(t, s, "脚本", "read")
	l, dial := servePipes(t, s)
	connections := make([]net.Conn, 256)
	for i := range connections {
		connections[i] = dial()
	}
	if _, err := dial().Read(make([]byte, 1)); err != io.EOF || len(l.pending) != 256 {
		t.Fatal("没有在第 257 个连接时拒绝", err)
	}
	_, other := servePipes(t, s)
	exchange(t, other(), "GET", "info", "", token)
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	check(t, l.srv.Shutdown(ctx))
	for _, c := range connections {
		if _, err := c.Read(make([]byte, 1)); err != io.EOF {
			t.Fatal("首字节等待未取消", err)
		}
	}
}

func TestTLSKeyLifetime(t *testing.T) {
	s, _ := fixture(t)
	token, _ := issue(t, s, "脚本", "read")
	_, dial := servePipes(t, s)
	first := encrypted(t, dial()).ConnectionState().PeerCertificates[0]
	path := filepath.Join(s.Entry.Paths.SecretsDir, "api-tls.key")
	stat, err := os.Stat(path)
	check(t, err)
	_, again := servePipes(t, New(s.Deps))
	second := encrypted(t, again()).ConnectionState().PeerCertificates[0]
	if stat.Mode() != 0600 || !bytes.Equal(first.RawSubjectPublicKeyInfo, second.RawSubjectPublicKeyInfo) {
		t.Fatal("私钥权限不对或重启后公钥改变")
	}
	check(t, os.Chmod(path, 0644))
	_, broken := servePipes(t, New(s.Deps))
	bad := tls.Client(broken(), &tls.Config{InsecureSkipVerify: true})
	if bad.Handshake() == nil {
		t.Fatal("权限过宽时仍能连接 TLS")
	}
	exchange(t, broken(), "GET", "info", "", token)
	after, err := os.Stat(path)
	check(t, err)
	if !os.SameFile(stat, after) || after.Mode() != 0644 {
		t.Fatal("私钥被替换或修改")
	}
}

func TestVerifyVectors(t *testing.T) {
	data, err := os.ReadFile("testdata/verify_vectors.json")
	check(t, err)
	var cases struct{ Vectors []map[string]string }
	check(t, json.Unmarshal(data, &cases))
	for i, v := range cases.Vectors {
		t.Run(v["note"], func(t *testing.T) {
			spki, err := hex.DecodeString(v["spki_hex"])
			check(t, err)
			fp := sha256.Sum256(spki)
			if digest(v["key"]) != v["key_hash_hex"] || base64.RawURLEncoding.EncodeToString(fp[:]) != v["fp"] {
				t.Fatalf("管理密钥摘要得到 %s，预期 %s；公钥指纹得到 %s，预期 %s", digest(v["key"]), v["key_hash_hex"], base64.RawURLEncoding.EncodeToString(fp[:]), v["fp"])
			}
			s, _ := fixture(t)
			id, nonce, sig := v["key_id"], v["nonce"], v["client_proof"]
			check(t, s.Store.SetSetting(t.Context(), "machine_id", v["machine_id"]))
			check(t, s.Store.Write(t.Context(), func(tx *sql.Tx) error {
				_, err := tx.Exec(`INSERT INTO api_keys(id,name,scope,hash,created_at) VALUES(?,'手机','read',?,1)`, id, v["key_hash_hex"])
				return err
			}))
			l, dial := servePipes(t, s)
			srv := l.srv
			s.tlsConfig.Certificates[0].Leaf.RawSubjectPublicKeyInfo = spki
			body := fmt.Sprintf(`{"key_id":%q,"nonce":%q,"proof":%q}`, id, nonce, sig)
			out := exchange(t, encrypted(t, dial()), "POST", "verify", body, "")
			if keys, err := s.keys(t.Context()); err != nil || keys[0].Used != 0 || out["machine_id"] != v["machine_id"] || out["proof"] != v["server_proof"] {
				t.Fatalf("核对结果为 %v，预期机器编号 %s、证明 %s，最近使用时间应保持为空。读取密钥记录的错误为 %v", out, v["machine_id"], v["server_proof"], err)
			}
			const path = "/api/v1/verify"
			post := func(h http.Handler, data string, headers ...string) *httptest.ResponseRecorder {
				return call(h, "POST", "https://"+address+path, data, "", address, headers...)
			}
			wrong := post(srv.Handler, strings.Replace(body, sig, v["server_proof"], 1))
			expect(t, wrong, 401, "invalid_key")
			if i != 0 {
				return
			}
			expect(t, call(srv.Handler, "POST", path, body, "", address), 404, "not_found")
			expect(t, post(s.Control(), body), 404, "not_found")
			expect(t, post(srv.Handler, "", "Origin"), 403, "origin_not_allowed")
			expect(t, post(srv.Handler, "", "Via"), 403, "domain_not_allowed")
			expect(t, call(srv.Handler, "POST", "https://"+address+path, body, "", "other.example.org"), 421, "wrong_host")
			for _, bad := range []string{body + strings.Repeat(" ", 4096), body[:len(body)-1] + `,"extra":0}`, strings.Replace(body, id, "UPPER123", 1), strings.Replace(body, nonce, nonce+"=", 1), strings.Replace(body, sig, sig[1:], 1)} {
				expect(t, post(srv.Handler, bad), 400, "bad_request")
			}
			other, _ := servePipes(t, New(s.Deps))
			forwarded := post(other.srv.Handler, body)
			missing := post(srv.Handler, strings.Replace(body, id, "00000000", 1))
			expect(t, call(s.Control(), "DELETE", keyPath+"/"+id, "", "", "ctl"), 200, "")
			for _, w := range []*httptest.ResponseRecorder{forwarded, missing, post(srv.Handler, body)} {
				if expect(t, w, 401, "invalid_key")["error"] != "核对没有通过，请检查管理密钥" || !reflect.DeepEqual(w.Header(), wrong.Header()) || w.Body.String() != wrong.Body.String() {
					t.Fatal("核对失败的响应有差别")
				}
			}
			for range 27 {
				expect(t, post(srv.Handler, body), 401, "invalid_key")
			}
			expect(t, post(srv.Handler, body), 429, "too_many_failures")
		})
	}
}
