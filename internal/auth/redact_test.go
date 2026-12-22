package auth

import "testing"

func TestSensitiveNamesAndScrubText(t *testing.T) {
	for _, name := range []string{
		"-hft", "hft", "--api-key", "--api-key-file", "API_KEY", "APIKEY", "MY_APIKEY",
		"DB_PASSWORD", "MY_SECRET_TEXT", "--auth-token-file", "AUTHTOKEN", "MY_AUTHTOKEN_FILE",
		"--access-token-a", "ACCESSTOKEN", "AccessTokenFile", "MY_BEARER_KEY",
		"token", "--hf-token", "HF_TOKEN", "OPENAI_TOKEN", "MYTOKEN",
	} {
		if !IsSensitiveName(" \t" + name + " ") {
			t.Errorf("未识别凭证字段 %q", name)
		}
		if got := ScrubText(name + "=secret"); got != name+"=[已隐藏]" {
			t.Errorf("%s 脱敏结果为 %q", name, got)
		}
	}
	for _, name := range []string{
		"--max-total-tokens", "--max-tokens", "--image-min-tokens", "--image-max-tokens", "--n-tokens",
		"MAX_TOKENS", "TOKEN_LIMIT", "--token-count", "--tokenizer", "--my-hft", "MYHFT", "-hft-size",
	} {
		if IsSensitiveName(name) {
			t.Errorf("把普通字段 %q 识别成凭证", name)
		}
		if text := name + "=128"; ScrubText(text) != text {
			t.Errorf("误脱敏 %q", text)
		}
	}
}

func TestScrubTextKeepsTokenCounts(t *testing.T) {
	text := `Environment="MY_APIKEY=two words" max_total_tokens=4096 --max-tokens 2048 image_min_tokens=128 -hft value`
	want := `Environment="MY_APIKEY=[已隐藏]" max_total_tokens=4096 --max-tokens 2048 image_min_tokens=128 -hft [已隐藏]`
	if got := ScrubText(text); got != want {
		t.Errorf("脱敏结果为 %q，期望 %q", got, want)
	}
}
