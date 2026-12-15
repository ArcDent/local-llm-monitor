package framework

import (
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"fmt"
)

//go:embed llamacpp_params.json
var llamaParams []byte

// CatalogDigest 同时标识内置参数说明和帮助解析规则。
func CatalogDigest() string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(string(llamaParams)+"\x00"+helpParserVersion)))
}

type ParamDef struct {
	Canonical      string   `json:"canonical"`
	Aliases        []string `json:"aliases"`
	Negated        []string `json:"negated"`
	ValueType      string   `json:"value_type"`
	EnumValues     []string `json:"enum_values"`
	Min            *float64 `json:"min"`
	Max            *float64 `json:"max"`
	Repeatable     bool     `json:"repeatable"`
	Common         bool     `json:"common"`
	Protected      bool     `json:"protected"`
	RemoteEditable bool     `json:"remote_editable"`
	Conflicts      []string `json:"conflicts"`
	HardwareReq    []string `json:"hardware_req"`
	Description    string   `json:"description"`
}

type ParamCatalog struct {
	params []ParamDef
	byFlag map[string]*ParamDef
}

func LoadParamCatalog(framework string) (*ParamCatalog, error) {
	if framework != "llama.cpp" {
		return nil, fmt.Errorf("不支持的框架 %q", framework)
	}
	c := &ParamCatalog{byFlag: make(map[string]*ParamDef)}
	if err := json.Unmarshal(llamaParams, &c.params); err != nil {
		return nil, err
	}
	for i := range c.params {
		def := &c.params[i]
		c.byFlag[def.Canonical] = def
		for _, flag := range def.Aliases {
			c.byFlag[flag] = def
		}
		for _, flag := range def.Negated {
			c.byFlag[flag] = def
		}
	}
	return c, nil
}

func (c *ParamCatalog) Lookup(flag string) (*ParamDef, bool) {
	def, ok := c.byFlag[flag]
	return def, ok
}

func (c *ParamCatalog) IsProtected(flag string) bool {
	def, ok := c.Lookup(flag)
	return ok && def.Protected
}

func (c *ParamCatalog) IsRepeatable(flag string) bool {
	def, ok := c.Lookup(flag)
	return ok && def.Repeatable
}

func (c *ParamCatalog) IsRemoteEditable(flag string) bool {
	def, ok := c.Lookup(flag)
	return ok && def.RemoteEditable
}

func (c *ParamCatalog) All() []ParamDef { return append([]ParamDef(nil), c.params...) }
