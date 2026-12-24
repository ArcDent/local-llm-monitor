package modelmeta

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"local-llm-monitor/internal/framework"
)

// ParseStrata 让推荐配置和权重统计使用同一次读取的模型配置，不读取张量。
func ParseStrata(ctx context.Context, path string) (ModelMetadata, framework.StrataModel, error) {
	if err := ctx.Err(); err != nil {
		return ModelMetadata{}, framework.StrataModel{}, err
	}
	model, err := framework.LoadStrataModel(path)
	if err != nil {
		return ModelMetadata{}, model, err
	}
	m := ModelMetadata{Format: FormatStrata, ModelPath: path, Name: model.Name, Architecture: model.Arch, Confidence: ConfidenceMedium}
	var vision struct{ MMProj string }
	if raw := model.Config["vision"]; raw != nil {
		_ = json.Unmarshal(raw, &vision)
	}
	loaded := shardSet{paths: make(map[string]*loadedShard), bySize: make(map[int64][]*loadedShard)}
	for i, arg := range append(model.Args, vision.MMProj) {
		switch strings.ToLower(filepath.Ext(arg)) {
		case ".gguf", ".strata", ".safetensors":
		default:
			continue
		}
		// 主权重只写首片。配套权重可能只用到某一片，不展开整组。
		files := []string{arg}
		if i > 0 && (model.Args[i-1] == "--native" || model.Args[i-1] == "--model") {
			files, err = ggufGroup(arg, nil, maxSplitCount)
			if err != nil {
				return ModelMetadata{}, model, err
			}
		}
		for _, file := range files {
			if err := ctx.Err(); err != nil {
				return ModelMetadata{}, model, err
			}
			info, err := os.Stat(file)
			if err != nil || !info.Mode().IsRegular() {
				return ModelMetadata{}, model, fmt.Errorf("无法读取模型权重 %s，请重新准备模型", file)
			}
			if _, seen := loaded.shard(file, info); !seen {
				m.TotalWeightBytes += uint64(info.Size())
				m.ShardFiles = append(m.ShardFiles, file)
			}
		}
	}
	return m, model, nil
}
