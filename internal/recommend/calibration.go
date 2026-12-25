package recommend

import (
	"cmp"
	"context"
	"crypto/sha256"
	"database/sql"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/unitgen"
)

func HardwareKey(host hostprobe.HostSnapshot) string {
	cards := make([]string, 0, len(host.GPUs))
	for _, g := range host.GPUs {
		cards = append(cards, fmt.Sprintf("%s:%d", g.Name, g.TotalVRAMBytes))
	}
	slices.Sort(cards)
	return fmt.Sprintf("%x", sha256.Sum256([]byte(fmt.Sprintf("%q:%q", host.CPU.Model, cards))))
}

func ParamsKey(args []instance.ArgEntry, env []unitgen.EnvPair) string {
	return CalibrationParamsKey("", args, env)
}

// CalibrationParamsKey 与估算时共用同一组资源参数，忽略显卡标识和按空闲显存反推的比例。
func CalibrationParamsKey(fw string, args []instance.ArgEntry, env []unitgen.EnvPair) string {
	return CalibrationParamsKeyWithCards(fw, args, env, 0)
}

// CalibrationParamsKeyWithCards 优先按实际选中卡数分组，未提供时才从启动参数推算。
func CalibrationParamsKeyWithCards(fw string, args []instance.ArgEntry, env []unitgen.EnvPair, cards int) string {
	frameworks := []string{fw}
	if fw == "" {
		frameworks = []string{llama, sglang, kt, vllm}
	}
	p := params{}
	for _, name := range frameworks {
		cat, err := framework.LoadParamCatalog(name)
		if err != nil {
			continue
		}
		for _, a := range args {
			if d, ok := cat.Lookup(a.Flag); ok && !d.Protected {
				key := d.Canonical
				if slices.Contains(d.Negated, a.Flag) {
					key = a.Flag
				}
				p[key] = strings.Join(a.AllValues(), "\x00")
			}
		}
	}
	if cards <= 0 {
		cards = visibleCount(env)
	}
	return calibrationKey(p, cards)
}

func visibleCount(env []unitgen.EnvPair) int {
	for _, p := range env {
		if p.Key == visibleDevices {
			return strings.Count(p.Value, ",") + 1
		}
	}
	return 0
}

func calibrationKey(p params, visible int) string {
	if ts := strings.TrimSpace(p["--tensor-split"]); visible == 0 && ts != "" {
		visible = strings.Count(strings.ReplaceAll(ts, "/", ","), ",") + 1
	}
	tp := p.integer("--tp-size", p.integer("--tensor-parallel-size", 1))
	dp := p.integer("--dp-size", p.integer("--data-parallel-size", 1))
	entries := []string{fmt.Sprintf("cards=%d,tp=%d,dp=%d", cmp.Or(visible, tp), tp, dp)}
	if devices := strings.TrimSpace(p["--device"]); devices != "" {
		entries = append(entries, fmt.Sprintf("devices=%d", strings.Count(devices, ",")+1))
	}
	for flag, value := range p {
		switch flag {
		case "--context-length", "--max-total-tokens", "--max-model-len":
			if n, ok := framework.ParseHumanInt(value, "human_auto"); ok {
				value = strconv.Itoa(n)
				break
			}
			fallthrough
		case "--ctx-size", "--parallel", "--max-running-requests", "--max-num-seqs",
			"--batch-size", "--ubatch-size", "--n-gpu-layers", "--n-cpu-moe", "--kt-num-gpu-experts", "--paged-experts-num-resident":
			if n, err := strconv.Atoi(value); err == nil {
				value = strconv.Itoa(n)
			}
		case "--disable-cuda-graph", "--enforce-eager", "--enable-paged-experts", "--cpu-moe", "--swa-full":
			value = "on"
		case "--cache-type-k", "--cache-type-v", "--kv-cache-dtype", "--kt-method", "--split-mode":
			value = strings.ToLower(strings.TrimSpace(value))
		default:
			// 旧版忽略这些参数的单值。只有两个以上的值才有分隔符，保留旧样本的分组。
			if !strings.Contains(value, "\x00") {
				continue
			}
		}
		entries = append(entries, flag+"="+value)
	}
	slices.Sort(entries)
	return fmt.Sprintf("%x", sha256.Sum256([]byte(fmt.Sprintf("%q", entries))))
}

// IdleWindow 由同一生产实例的采样方持有。未就绪、非空闲或读数不稳定均打断连续采样。
type IdleWindow struct {
	invocation string
	count      int
	vram, ram  [5]int64
}

func (w *IdleWindow) Observe(invocation string, stableIdle bool, vram, ram int64) (int64, int64, bool) {
	if invocation != w.invocation || !stableIdle {
		*w = IdleWindow{invocation: invocation}
	}
	if !stableIdle || invocation == "" || w.count == len(w.vram) {
		return 0, 0, false
	}
	w.vram[w.count], w.ram[w.count] = vram, ram
	w.count++
	if w.count < len(w.vram) {
		return 0, 0, false
	}
	return median(w.vram[:]), median(w.ram[:]), true
}

// 预计值应使用未校准的实际占用，不包含安全余量。实测值取同一次启动的空载中位数。
func RecordCalibration(ctx context.Context, st *store.Store, r store.CalibrationRecord) error {
	if r.Framework == strata {
		return nil
	}
	if r.InstanceID == "" || r.InvocationID == "" {
		return fmt.Errorf("校准记录缺少生产实例或本次启动标识")
	}
	if r.CreatedAt == 0 {
		r.CreatedAt = time.Now().UnixMilli()
	}
	if r.VRAMDeltaBytes == 0 {
		r.VRAMDeltaBytes = r.MeasuredVRAMBytes - r.PredictedVRAMBytes
	}
	if r.RAMDeltaBytes == 0 {
		r.RAMDeltaBytes = r.MeasuredRAMBytes - r.PredictedRAMBytes
	}
	return st.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO recommendation_calibrations
		(hardware_key,framework,framework_digest,model_fingerprint,quant_key,params_key,instance_id,invocation_id,
		 predicted_vram_bytes,measured_vram_bytes,vram_delta_bytes,predicted_ram_bytes,measured_ram_bytes,ram_delta_bytes,created_at)
		 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(instance_id,invocation_id) DO NOTHING`,
			r.HardwareKey, r.Framework, r.FrameworkDigest, r.ModelFingerprint, r.QuantKey, r.ParamsKey, r.InstanceID, r.InvocationID,
			r.PredictedVRAMBytes, r.MeasuredVRAMBytes, r.VRAMDeltaBytes, r.PredictedRAMBytes, r.MeasuredRAMBytes, r.RAMDeltaBytes, r.CreatedAt)
		return err
	})
}

// CalibrationQuery 按模型量化和 CalibrationParamsKey 精确匹配，空值不代表任意配置。
type CalibrationQuery struct {
	HardwareKey, Framework, FrameworkDigest, ModelFingerprint string
	QuantKey, ParamsKey                                       string
	VRAMOverheadBytes, RAMOverheadBytes                       uint64
}

type calibration struct {
	vram, ram int64
	samples   int
}

// 一次请求内硬件、框架、模型和量化不变，模拟停服也复用同一组查询结果。
type calibrationCache struct {
	ctx     context.Context
	store   *store.Store
	query   CalibrationQuery
	samples map[string]calibration
	err     error
}

func (c *calibrationCache) lookup(p params, cards int) calibration {
	if c == nil || c.err != nil {
		return calibration{}
	}
	q := c.query
	q.ParamsKey = calibrationKey(p, cards)
	if cal, ok := c.samples[q.ParamsKey]; ok {
		return cal
	}
	cal, err := loadCalibration(c.ctx, c.store, q)
	c.err = err
	c.samples[q.ParamsKey] = cal
	return cal
}

func median(a []int64) int64 {
	slices.Sort(a)
	x, y := a[(len(a)-1)/2], a[len(a)/2]
	if x < 0 && y >= 0 {
		return (x + y) / 2
	}
	return x/2 + y/2 + (x%2+y%2)/2
}

func loadCalibration(ctx context.Context, st *store.Store, q CalibrationQuery) (calibration, error) {
	if q.Framework == strata {
		return calibration{}, nil
	}
	rows, err := st.DB().QueryContext(ctx, `SELECT invocation_id,vram_delta_bytes,ram_delta_bytes
		FROM recommendation_calibrations WHERE hardware_key=? AND framework=? AND framework_digest=? AND model_fingerprint=?
		AND quant_key=? AND params_key=? ORDER BY id`,
		q.HardwareKey, q.Framework, q.FrameworkDigest, q.ModelFingerprint, q.QuantKey, q.ParamsKey)
	if err != nil {
		return calibration{}, err
	}
	defer rows.Close()
	seen := map[string]bool{}
	var vram, ram []int64
	for rows.Next() {
		var id string
		var v, r int64
		if err := rows.Scan(&id, &v, &r); err != nil {
			return calibration{}, err
		}
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		vram = append(vram, v)
		ram = append(ram, r)
	}
	if err := rows.Err(); err != nil {
		return calibration{}, err
	}
	c := calibration{samples: len(vram)}
	if c.samples >= 3 {
		c.vram, c.ram = median(vram), median(ram)
	}
	return c, nil
}

func limited(delta int64, overhead uint64) int64 {
	limit := int64(overhead/100*15 + overhead%100*15/100)
	return max(-limit, min(delta, limit))
}

func LookupCalibration(ctx context.Context, st *store.Store, q CalibrationQuery) (vramDelta, ramDelta int64, samples int, applied bool, err error) {
	c, err := loadCalibration(ctx, st, q)
	if q.VRAMOverheadBytes == 0 || q.RAMOverheadBytes == 0 {
		// 未提供当前配置的基线时，只按单卡、单并发固定开销限幅。
		base := measurement{RecommendationTier: RecommendationTier{Concurrency: 1}}
		(&engine{fw: q.Framework}).overhead(&base, nil, 1)
		q.VRAMOverheadBytes = cmp.Or(q.VRAMOverheadBytes, base.Usage.VRAMOverheadBytes)
		q.RAMOverheadBytes = cmp.Or(q.RAMOverheadBytes, base.Usage.RAMOverheadBytes)
	}
	return limited(c.vram, q.VRAMOverheadBytes), limited(c.ram, q.RAMOverheadBytes), c.samples, c.samples >= 3, err
}
