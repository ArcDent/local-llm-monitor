package framework

import (
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
)

//go:embed llamacpp_params.json
var llamaParams []byte

//go:embed sglang_params.json
var sglangParams []byte

//go:embed ktransformers_params.json
var ktParams []byte

//go:embed vllm_params.json
var vllmParams []byte

//go:embed strata_params.json
var strataParams []byte

var catalogs = map[string][]byte{
	FrameworkLlamaCpp: llamaParams, FrameworkSGLang: sglangParams,
	FrameworkKTransformers: ktParams, FrameworkVLLM: vllmParams, FrameworkStrata: strataParams,
}

func CatalogDigest() string { return CatalogDigestFor(FrameworkLlamaCpp) }

func CatalogDigestFor(framework string) string {
	const schema = "2"
	return fmt.Sprintf("%x", sha256.Sum256([]byte(string(catalogs[framework])+"\x00"+helpParserVersion+"\x00"+versionParserVersion+"\x00"+schema)))
}

type ParamDef struct {
	Canonical      string   `json:"canonical"`
	Aliases        []string `json:"aliases"`
	Negated        []string `json:"negated"`
	ValueType      string   `json:"value_type"`
	NumberFormat   string   `json:"number_format,omitempty"`
	OptionalValue  bool     `json:"optional_value,omitempty"`
	Variadic       bool     `json:"variadic,omitempty"`
	Arity          int      `json:"arity,omitempty"`
	Ordered        bool     `json:"ordered,omitempty"`
	Deprecated     bool     `json:"deprecated,omitempty"`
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
	Layer          string   `json:"layer,omitempty"`   // 仅 Strata 使用，取值见 Layer*。
	Engines        []string `json:"engines,omitempty"` // 仅 Strata 使用，空表示对全部引擎有效。
}

var humanInteger = regexp.MustCompile(`^([0-9]+(?:\.[0-9]+)?)([kmgtKMGT])$`)

// ParseHumanInt 按框架帮助公布的格式换算，返回 -1 表示由框架决定。
func ParseHumanInt(value, format string) (int, bool) {
	value = strings.TrimSpace(value)
	if format == "human_auto" && (value == "-1" || strings.EqualFold(value, "auto")) {
		return -1, true
	}
	m := humanInteger.FindStringSubmatch(value)
	if m == nil {
		n, err := strconv.Atoi(value)
		return n, err == nil && n >= 0
	}
	if format != "human" && format != "human_auto" {
		return 0, false
	}
	if i := strings.IndexByte("KMGT", m[2][0]); i >= 0 {
		n, err := strconv.Atoi(m[1])
		shift := 10 * (i + 1)
		if err != nil || n > math.MaxInt>>shift {
			return 0, false
		}
		return n << shift, true
	}
	// 框架对小写单位先用浮点数相乘，再舍去小数部分。
	n, err := strconv.ParseFloat(m[1], 64)
	n *= math.Pow10(3 * (strings.IndexByte("kmgt", m[2][0]) + 1))
	if err != nil || n >= float64(math.MaxInt)+1 {
		return 0, false
	}
	return int(n), true
}

type ParamCatalog struct {
	params []ParamDef
	byFlag map[string]*ParamDef
}

// CatalogFor 返回共享的只读参数目录。探测帮助时要添加版本别名，仍单独加载。
func (r *Registry) CatalogFor(framework string) (*ParamCatalog, error) {
	if framework == "" {
		framework = FrameworkLlamaCpp
	}
	if framework == FrameworkLlamaCpp && r.catalog != nil {
		return r.catalog, nil
	}
	r.catalogMu.Lock()
	defer r.catalogMu.Unlock()
	if c := r.catalogs[framework]; c != nil {
		return c, nil
	}
	c, err := LoadParamCatalog(framework)
	if err != nil {
		return nil, err
	}
	if r.catalogs == nil {
		r.catalogs = make(map[string]*ParamCatalog)
	}
	r.catalogs[framework] = c
	return c, nil
}

func LoadParamCatalog(framework string) (*ParamCatalog, error) {
	data, ok := catalogs[framework]
	if !ok {
		return nil, fmt.Errorf("不支持的框架 %q", framework)
	}
	c := &ParamCatalog{byFlag: make(map[string]*ParamDef)}
	if err := json.Unmarshal(data, &c.params); err != nil {
		return nil, err
	}
	for i := range c.params {
		def := &c.params[i]
		if def.Arity == 0 && def.ValueType != "bool" {
			def.Arity = 1
		}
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
