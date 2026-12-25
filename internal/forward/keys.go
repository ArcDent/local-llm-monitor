package forward

import (
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"syscall"
)

type keyFile struct {
	mu   sync.Mutex
	info os.FileInfo
	keys []string
}

func (k *keyFile) read(path string) ([]string, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, errors.New("无法读取密钥文件，请检查路径和读取权限")
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() {
		return nil, errors.New("请选择常规文件作为密钥文件")
	}
	if st.Sys().(*syscall.Stat_t).Uid != uint32(os.Getuid()) {
		return nil, errors.New("请把密钥文件的属主改为当前用户")
	}
	if st.Mode().Perm()&^0600 != 0 {
		return nil, errors.New("密钥文件权限过宽，请改为 0600")
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.info != nil && os.SameFile(k.info, st) && k.info.ModTime() == st.ModTime() && k.info.Size() == st.Size() {
		return k.keys, nil
	}
	b, err := io.ReadAll(f)
	if err != nil {
		return nil, errors.New("读取密钥文件失败，请检查文件")
	}
	var keys []string
	for line := range strings.SplitSeq(string(b), "\n") {
		if key := strings.TrimSpace(line); key != "" && !strings.HasPrefix(key, "#") {
			keys = append(keys, key)
		}
	}
	if len(keys) == 0 {
		return nil, errors.New("密钥文件里没有密钥，请每行填一个密钥")
	}
	k.info, k.keys = st, keys
	return keys, nil
}

func authorized(h http.Header, keys []string) bool {
	scheme, token, _ := strings.Cut(h.Get("Authorization"), " ")
	if !strings.EqualFold(scheme, "Bearer") {
		token = ""
	}
	a, b := sha256.Sum256([]byte(token)), sha256.Sum256([]byte(h.Get("X-Api-Key")))
	match := 0
	for _, key := range keys {
		sum := sha256.Sum256([]byte(key))
		match |= subtle.ConstantTimeCompare(a[:], sum[:]) | subtle.ConstantTimeCompare(b[:], sum[:])
	}
	return match == 1
}
