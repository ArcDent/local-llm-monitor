package api

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net/http"
)

func decode32(s string) []byte {
	b, err := base64.RawURLEncoding.Strict().DecodeString(s)
	if err != nil || len(s) != 43 || len(b) != 32 {
		return nil
	}
	return b
}
func (s *Server) verify(w http.ResponseWriter, r *http.Request, address string) {
	keys, host := s.requestKeys(w, r, address)
	if keys == nil || !readBody(w, r, 4096) {
		return
	}
	var in map[string]string
	err := decode(r, &in, false)
	id, nonce, proof := in["key_id"], in["nonce"], decode32(in["proof"])
	if err != nil || len(in) != 3 || !keyID.MatchString(id) || decode32(nonce) == nil || proof == nil {
		reply(w, r, nil, badBody)
		return
	}
	var found *key
	hash := make([]byte, sha256.Size)
	for i, k := range keys {
		if k.ID == id {
			found = &keys[i]
			hash, err = hex.DecodeString(k.hash)
		}
	}
	mac := func(text string) []byte {
		m := hmac.New(sha256.New, hash)
		m.Write([]byte(text))
		return m.Sum(nil)
	}
	fp := sha256.Sum256(s.tlsConfig.Certificates[0].Leaf.RawSubjectPublicKeyInfo)
	payload := "\n" + id + "\n" + base64.RawURLEncoding.EncodeToString(fp[:]) + "\n" + nonce
	if !hmac.Equal(mac("llmon-verify-v1:c"+payload), proof) || err != nil || len(hash) != sha256.Size {
		found = nil
	}
	if !s.acceptKey(w, found, host, "核对没有通过，请检查管理密钥") {
		return
	}
	machine, err := s.machineID(r.Context())
	sig := mac("llmon-verify-v1:s" + payload + "\n" + machine)
	reply(w, r, object{"machine_id": machine, "proof": base64.RawURLEncoding.EncodeToString(sig)}, err)
}
