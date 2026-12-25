package api

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"local-llm-monitor/internal/instance"
)

var scopes = []string{"read", "operate", "full"}
var labels = map[string]string{"read": "只读", "operate": "看和启停", "full": "完全"}

type keyInput struct {
	Name    string   `json:"name"`
	Scope   string   `json:"scope"`
	Domains []string `json:"domains"`
}
type key struct {
	keyInput
	ID      string `json:"id"`
	Created int64  `json:"created_at"`
	Used    int64  `json:"last_used_at"`
	From    string `json:"last_used_from"`
	hash    string
}

var domainName = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$`)
var keyID = regexp.MustCompile(`^[a-z0-9]{8}$`)

func (in *keyInput) validate() error {
	in.Name = strings.TrimSpace(in.Name)
	if in.Name == "" || utf8.RuneCountInString(in.Name) > 40 || strings.ContainsFunc(in.Name, unicode.IsControl) {
		return badRequest("请给管理密钥填写 1 到 40 个字符的名字，不含控制字符")
	}
	if labels[in.Scope] == "" {
		return badRequest("请选择管理密钥权限，只读、看和启停或完全")
	}
	if len(in.Domains) > 10 {
		return badRequest("每把管理密钥最多填 10 个域名")
	}
	if in.Domains == nil {
		in.Domains = []string{}
	}
	for _, d := range in.Domains {
		if len(d) > 253 || !domainName.MatchString(d) || net.ParseIP(d) != nil {
			return badRequest("请填写小写域名，不带协议、端口、路径和通配符，不能填 IP")
		}
	}
	return nil
}
func digest(value string) string {
	h := sha256.Sum256([]byte(value))
	return hex.EncodeToString(h[:])
}
func (s *Server) keys(ctx context.Context) ([]key, error) {
	rows, err := s.Store.DB().QueryContext(ctx, `SELECT id,name,scope,hash,domains_json,created_at,coalesce(last_used_at,0),last_used_from FROM api_keys ORDER BY created_at,id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []key{}
	for rows.Next() {
		var k key
		var domains string
		if err = rows.Scan(&k.ID, &k.Name, &k.Scope, &k.hash, &domains, &k.Created, &k.Used, &k.From); err != nil {
			return nil, err
		}
		if err = json.Unmarshal([]byte(domains), &k.Domains); err != nil {
			return nil, err
		}
		out = append(out, k)
	}
	return out, rows.Err()
}
func (s *Server) changeKey(r *http.Request) (any, error) {
	ctx, id := r.Context(), r.PathValue("id")
	var k key
	if r.Method != "DELETE" {
		if err := decode(r, &k.keyInput, false); err != nil {
			return nil, err
		}
		if err := k.validate(); err != nil {
			return nil, err
		}
	}
	domains, _ := json.Marshal(k.Domains)
	out := object{"ok": true}
	err := s.Store.Write(ctx, func(tx *sql.Tx) error {
		if r.Method == "DELETE" {
			return tx.QueryRow(`DELETE FROM api_keys WHERE id=? RETURNING id`, id).Scan(&k.ID)
		}
		var exists bool
		if err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM api_keys WHERE name=? AND id<>?)`, k.Name, id).Scan(&exists); err != nil {
			return err
		}
		if exists {
			return &instance.ConflictError{Owner: "管理密钥名字重复，请换个名字"}
		}
		if r.Method == "POST" {
			var b [32]byte
			rand.Read(b[:])
			k.ID = strings.ToLower(rand.Text()[:8])
			secret := "llmon_" + k.ID + "_" + base64.RawURLEncoding.EncodeToString(b[:])
			k.Created = time.Now().UnixMilli()
			out = object{"key": k, "secret": secret}
			_, err := tx.Exec(`INSERT INTO api_keys(id,name,scope,hash,domains_json,created_at) VALUES(?,?,?,?,?,?)`, k.ID, k.Name, k.Scope, digest(secret), string(domains), k.Created)
			return err
		}
		err := tx.QueryRow(`UPDATE api_keys SET name=?,scope=?,domains_json=? WHERE id=? RETURNING id,created_at,coalesce(last_used_at,0),last_used_from`, k.Name, k.Scope, string(domains), id).Scan(&k.ID, &k.Created, &k.Used, &k.From)
		out = object{"key": k}
		return err
	})
	return out, err
}
func (s *Server) allowFailure() bool {
	b := &s.failures
	b.Lock()
	defer b.Unlock()
	now := time.Now()
	b.tokens = min(30, b.tokens+now.Sub(b.last).Seconds())
	b.last = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}
func (s *Server) requestKeys(w http.ResponseWriter, r *http.Request, address string) ([]key, string) {
	if len(r.Header.Values("Origin")) > 0 {
		fail(w, 403, "origin_not_allowed", "管理 API 不接受浏览器页面直接调用")
		return nil, ""
	}
	keys, err := s.keys(r.Context())
	if err != nil {
		reply(w, r, nil, err)
		return nil, ""
	}
	host := strings.ToLower(r.Host)
	ap, err := netip.ParseAddrPort(host)
	ip, port, _ := net.SplitHostPort(address)
	standard := r.TLS == nil && port == "80" || r.TLS != nil && port == "443"
	direct := err == nil && ap.String() == address || standard && host == strings.TrimSuffix(address, ":"+port)
	if direct || (host == "localhost:"+port || standard && host == "localhost") && net.ParseIP(ip).IsLoopback() {
		for _, h := range []string{"X-Forwarded-For", "Forwarded", "X-Real-IP", "CF-Connecting-IP", "Via"} {
			if len(r.Header.Values(h)) != 0 {
				fail(w, 403, "domain_not_allowed", "请求经过了代理，但 Host 不是域名，请让代理保留原来的 Host")
				return nil, ""
			}
		}
		return keys, ""
	}
	if name, port, err := net.SplitHostPort(host); err == nil && !strings.HasPrefix(host, "[") {
		if _, err := strconv.ParseUint(port, 10, 16); err == nil {
			host = name
		}
	}
	if !slices.ContainsFunc(keys, func(k key) bool { return slices.Contains(k.Domains, host) }) {
		fail(w, 421, "wrong_host", "Host 不是管理 API 的监听地址，也不是任何密钥写明的域名")
		return nil, ""
	}
	return keys, host
}
func (s *Server) acceptKey(w http.ResponseWriter, found *key, host, message string) bool {
	switch {
	case found == nil && !s.allowFailure():
		w.Header().Set("Retry-After", "1")
		fail(w, 429, "too_many_failures", "密钥错得太多，请稍后再试")
	case found == nil:
		fail(w, 401, "invalid_key", message)
	case host != "" && !slices.Contains(found.Domains, host):
		fail(w, 403, "domain_not_allowed", "这把密钥不能从 "+host+" 使用，请在管理 API 设置里给它加上这个域名")
	default:
		return true
	}
	return false
}
func (s *Server) authorize(w http.ResponseWriter, r *http.Request, address, need string) *key {
	keys, host := s.requestKeys(w, r, address)
	if keys == nil {
		return nil
	}
	value, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	hash := digest(value)
	var found *key
	for i, k := range keys {
		if subtle.ConstantTimeCompare([]byte(hash), []byte(k.hash)) == 1 && ok && len(r.Header.Values("Authorization")) == 1 {
			found = &keys[i]
		}
	}
	if !s.acceptKey(w, found, host, "管理密钥不对或已吊销，请在请求头写 Authorization: Bearer <管理密钥>") {
		return nil
	}
	if slices.Index(scopes, found.Scope) < slices.Index(scopes, need) {
		send(w, 403, object{"error": fmt.Sprintf("这把密钥的权限是「%s」，这个操作需要「%s」", labels[found.Scope], labels[need]), "code": "forbidden", "details": object{"need": need}})
		return nil
	}
	return found
}
func (s *Server) recordUse(r *http.Request, found *key) {
	if now := time.Now().UnixMilli(); now-found.Used >= 60000 {
		ctx := r.Context()
		peer, _, _ := net.SplitHostPort(r.RemoteAddr)
		_ = s.Store.Write(ctx, func(tx *sql.Tx) error {
			_, err := tx.Exec(`UPDATE api_keys SET last_used_at=?,last_used_from=? WHERE id=? AND coalesce(last_used_at,0)<=?`, now, peer, found.ID, now-60000)
			return err
		})
	}
}
