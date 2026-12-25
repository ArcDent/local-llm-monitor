package api

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"net"
	"os"
	"syscall"
	"time"

	"local-llm-monitor/internal/platform"
)

func tlsKey(path string) (*ecdsa.PrivateKey, error) {
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			return nil, err
		}
		der, err := x509.MarshalECPrivateKey(key)
		if err != nil {
			return nil, err
		}
		return key, platform.WritePrivateFileAtomic(path, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der}))
	} else if err != nil {
		return nil, err
	} else if info.Mode()&^0600 != 0 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Getuid()) {
		return nil, errors.New("需要当前用户的普通文件，权限不能宽于 600")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	block, _ := pem.Decode(data)
	if block == nil || block.Type != "EC PRIVATE KEY" {
		return nil, errors.New("无法读取 PEM 私钥")
	}
	key, err := x509.ParseECPrivateKey(block.Bytes)
	if err != nil || key.Curve != elliptic.P256() {
		return nil, errors.New("需要 ECDSA P-256 私钥")
	}
	return key, nil
}
func (s *Server) initTLS(path string) error {
	key, err := tlsKey(path)
	if err != nil {
		return err
	}
	now := time.Now()
	cert := &x509.Certificate{Subject: pkix.Name{CommonName: "local-llm-monitor"}, NotBefore: now.AddDate(0, 0, -1), NotAfter: now.AddDate(20, 0, 0)}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, key.Public(), key)
	if err != nil {
		return err
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		return err
	}
	s.tlsConfig = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}},
		MinVersion: tls.VersionTLS13, MaxVersion: tls.VersionTLS13, NextProtos: []string{"http/1.1"}, SessionTicketsDisabled: true}
	return nil
}

type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (c bufferedConn) Read(p []byte) (int, error) { return c.r.Read(p) }
func (s *Server) classify(ctx context.Context, c net.Conn, l *listener) {
	defer func() { <-l.pending }()
	stop := context.AfterFunc(ctx, func() { c.Close() })
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	r := bufio.NewReader(c)
	first, err := r.Peek(1)
	if !stop() || err != nil || first[0] == 0x16 && s.tlsConfig == nil {
		c.Close()
		return
	}
	c.SetReadDeadline(time.Time{})
	var conn net.Conn = bufferedConn{c, r}
	if first[0] == 0x16 {
		conn = tls.Server(conn, s.tlsConfig)
	}
	select {
	case l.ready <- conn:
	case <-ctx.Done():
		c.Close()
	}
}
