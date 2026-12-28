package auth

import "testing"

func TestSensitiveNamesAndScrubText(t *testing.T) {
	for _, name := range []string{
		"-hft", "hft", "--api-key", "--api-key-file", "API_KEY", "APIKEY", "MY_APIKEY",
		"DB_PASSWORD", "MY_SECRET_TEXT", "--auth-token-file", "AUTHTOKEN", "MY_AUTHTOKEN_FILE",
		"--access-token-a", "ACCESSTOKEN", "AccessTokenFile", "MY_BEARER_KEY",
		"token", "--hf-token", "HF_TOKEN", "OPENAI_TOKEN", "MYTOKEN", "STREAM_TOKEN", "TURN_TOKEN", "-turn-token",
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
		"--bucket-time-to-first-token", "--tail-role-token", "--stream-token", "--turn-token", "--kt-max-deferred-experts-per-token",
	} {
		if IsSensitiveName(name) {
			t.Errorf("把普通字段 %q 识别成凭证", name)
		}
		if text := name + "=128"; ScrubText(text) != text {
			t.Errorf("误脱敏 %q", text)
		}
	}
}

func TestScrubCredentialLists(t *testing.T) {
	for text, want := range map[string]string{
		`api_key=["sk-x"]`:                                   `api_key=[已隐藏]`,
		`'api_key': ['sk-x', 'sk-y'], 'host': 'abc'`:         `'api_key': [已隐藏], 'host': 'abc'`,
		`Namespace(api_key=['sk-x'], host=abc)`:              `Namespace(api_key=[已隐藏], host=abc)`,
		`password=[group]example host=abc`:                   `password=[已隐藏] host=abc`,
		`api_key=(region)example, host=abc`:                  `api_key=[已隐藏], host=abc`,
		`api_key=[["one"],["two"]] host=abc`:                 `api_key=[已隐藏] host=abc`,
		`Namespace(api_key=(('one',), ('two',)), host=abc)`:  `Namespace(api_key=[已隐藏], host=abc)`,
		`api_key=('sk-)x', 'sk-y') host=abc`:                 `api_key=[已隐藏] host=abc`,
		"api_key=['sk-x', 'sk-y'\nhost=abc":                  "api_key=[已隐藏]\nhost=abc",
		`{\"api_key\": [\"sk-x\"], \"host\": 1}`:             `{\"api_key\": [已隐藏], \"host\": 1}`,
		`--stream-token 1 --hf-token test --turn-token true`: `--stream-token 1 --hf-token [已隐藏] --turn-token true`,
		`--stream-token --hf-token test`:                     `--stream-token --hf-token [已隐藏]`,
	} {
		if got := ScrubText(text); got != want {
			t.Errorf("%q 脱敏为 %q，期望 %q", text, got, want)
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

func TestScrubSystemdCredentials(t *testing.T) {
	for text, want := range map[string]string{
		`Environment='HTTP_PROXY=user:two words@proxy.invalid'`: `Environment='HTTP_PROXY=[已隐藏]@proxy.invalid'`,
		`HTTPS_PROXY="https://user:two words@proxy.invalid"`:    `HTTPS_PROXY="https://[已隐藏]@proxy.invalid"`,
		`Environment='HF_TOKEN=part1 part2' DEBUG=1`:            `Environment='HF_TOKEN=[已隐藏]' DEBUG=1`,
		"--hf-token \\\n    synthetic-value --ctx-size 4096":    "--hf-token \\\n    [已隐藏] --ctx-size 4096",
		"+ExecStart=/demo --api-key \\\r\n+\t'synthetic value'": "+ExecStart=/demo --api-key \\\r\n+\t[已隐藏]",
	} {
		if got := ScrubText(text); got != want {
			t.Errorf("%q 脱敏为 %q，期望 %q", text, got, want)
		}
	}
}

func TestScrubSystemdContinuations(t *testing.T) {
	for text, want := range map[string]string{
		`Environment='DB_PASSWORD=synthetic-first \
  synthetic-last' DEBUG=1`: `Environment='DB_PASSWORD=[已隐藏]' DEBUG=1`,
		`+Environment="HF_TOKEN=synthetic-first\
+  # 注释里的 " 不结束赋值
+; 另一行注释
+  synthetic-middle \
+  synthetic-last"`: `+Environment="HF_TOKEN=[已隐藏]"`,
		`-ExecStart=/demo --api-key "synthetic-first \
-# 注释
-  synthetic-last" --max-tokens 128`: `-ExecStart=/demo --api-key [已隐藏] --max-tokens 128`,
		`ExecStart=/demo --api-key "Bearer \
  synthetic-last" --bucket-time-to-first-token 0.5`: `ExecStart=/demo --api-key [已隐藏] --bucket-time-to-first-token 0.5`,
		"--hf-token \\\r\n; 注释\r\n  'synthetic-first \\\r\n  synthetic-last'": "--hf-token \\\r\n; 注释\r\n  [已隐藏]",
		`Environment="HTTP_PROXY=synthetic-user:synthetic-first \
  synthetic-last@proxy.invalid:8080"`: `Environment="HTTP_PROXY=[已隐藏]@proxy.invalid:8080"`,
		`+Environment=HTTP_PROXY=synthetic-user:synthetic-first \
+  ; 注释
+  synthetic-last=synthetic-end@proxy.invalid DEBUG=1`: `+Environment=HTTP_PROXY=[已隐藏]@proxy.invalid DEBUG=1`,
		`Environment=HTTPS_PROXY=https://synthetic-user:synthetic-first\
synthetic-last@proxy.invalid`: `Environment=HTTPS_PROXY=https://[已隐藏]@proxy.invalid`,
		`Environment=HTTP_PROXY=proxy.invalid \
  HTTPS_PROXY=https://synthetic-user:synthetic-pass@proxy.invalid`: `Environment=HTTP_PROXY=proxy.invalid \
  HTTPS_PROXY=https://[已隐藏]@proxy.invalid`,
	} {
		if got := ScrubText(text); got != want {
			t.Errorf("%q 脱敏为 %q，期望 %q", text, got, want)
		}
	}
	const keep = `+ExecStart=/demo --max-tokens 128 \
+# 注释
+  --bucket-time-to-first-token 0.5
Environment=HTTP_PROXY=proxy.invalid
another@example.org
普通文本 "第一行
第二行"`
	if got := ScrubText(keep); got != keep {
		t.Errorf("误改了非敏感文本：%q", got)
	}
}

func TestProxyRedaction(t *testing.T) {
	for _, key := range []string{"HTTP_PROXY", "https_proxy", "ALL_PROXY"} {
		for _, prefix := range []string{"", "socks5://"} {
			text := key + "=" + prefix + "user:synthetic@pass@proxy.invalid:8080"
			if got := ScrubText(text); got != key+"="+prefix+"[已隐藏]@proxy.invalid:8080" {
				t.Errorf("代理地址脱敏结果不对：%q", got)
			}
		}
		for _, value := range []string{"http://user:pass@10.0.0.1:8080", "user:pass@host:8080", "http://user:pa'ss@host"} {
			if !IsSensitiveEnv(key, value) {
				t.Errorf("%s 带用户信息未识别为敏感", key)
			}
		}
		if IsSensitiveEnv(key, "http://10.0.0.1:8080") {
			t.Errorf("%s 不带用户信息误判为敏感", key)
		}
	}
	if got := ScrubText("http://user:pa'ss@host"); got != "http://[已隐藏]@host" {
		t.Fatal(got)
	}
	if got := ScrubText("proxy=http://user:pass@10.0.0.1:8080/x ok"); got != "proxy=http://[已隐藏]@10.0.0.1:8080/x ok" {
		t.Fatalf("代理地址脱敏结果不对：%q", got)
	}
	const keep = `"http://127.0.0.1:8000","user":"a@b"`
	if got := ScrubText(keep); got != keep {
		t.Fatalf("跨引号误遮了地址：%q", got)
	}
}
