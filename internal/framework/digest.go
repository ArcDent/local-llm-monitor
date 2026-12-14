package framework

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"sort"
)

func ComputeBinaryDigest(binaryPath string) (string, error) {
	libraries, err := filepath.Glob(filepath.Join(filepath.Dir(binaryPath), "*.so*"))
	if err != nil {
		return "", err
	}
	files := append(libraries, binaryPath)
	sort.Strings(files)
	digest := sha256.New()
	for i, path := range files {
		if i > 0 && files[i-1] == path {
			continue
		}
		file, err := os.Open(path)
		if err != nil {
			return "", err
		}
		info, err := file.Stat()
		if err != nil {
			file.Close()
			return "", err
		}
		if info.IsDir() {
			file.Close()
			continue
		}
		// Include names and lengths so renames and file boundaries affect the digest.
		name := filepath.Base(path)
		binary.Write(digest, binary.LittleEndian, uint64(len(name)))
		io.WriteString(digest, name)
		binary.Write(digest, binary.LittleEndian, uint64(info.Size()))
		_, readErr := io.Copy(digest, file)
		closeErr := file.Close()
		if readErr != nil {
			return "", readErr
		}
		if closeErr != nil {
			return "", closeErr
		}
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}
