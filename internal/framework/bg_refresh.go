package framework

import (
	"context"
	"log/slog"
	"regexp"
	"strings"
	"sync"
)

const legacyDescription = "工具不了解此参数的含义，禁止远程修改"

var buildNumber = regexp.MustCompile(`^b[1-9][0-9]+$`)

func (r *Registry) StartBackgroundRefresh(ctx context.Context) (wait func()) {
	var wg sync.WaitGroup
	wg.Go(func() {
		rows, err := r.st.DB().QueryContext(ctx, `SELECT fv.id,fv.framework,fv.version,COALESCE(s.value,''),fv.unknown_flags_json,COALESCE(m.digest_version,1)
   FROM framework_versions fv LEFT JOIN settings s ON s.key='framework_catalog_digest:'||fv.id
   LEFT JOIN framework_version_meta m ON m.version_id=fv.id WHERE fv.probe_status!='removed'
   ORDER BY EXISTS(SELECT 1 FROM instances i WHERE i.framework_version_id=fv.id AND i.deleted_at IS NULL) DESC, fv.created_at,fv.id`)
		if err != nil {
			slog.Warn("读取待刷新框架版本失败", "error", err)
			return
		}
		type job struct {
			id    string
			force bool
		}
		var pending []job
		for rows.Next() {
			var id, framework, version, digest, unknown string
			var format int
			if err = rows.Scan(&id, &framework, &version, &digest, &unknown, &format); err != nil {
				break
			}
			force := framework == FrameworkLlamaCpp && !buildNumber.MatchString(version) || strings.Contains(unknown, legacyDescription)
			if force || digest != CatalogDigestFor(framework) || format < digestVersion {
				pending = append(pending, job{id, force})
			}
		}
		rows.Close()
		if err != nil || rows.Err() != nil {
			slog.Warn("读取待刷新框架版本失败")
			return
		}
		jobs := make(chan job)
		for range 2 {
			wg.Go(func() {
				for j := range jobs {
					if ctx.Err() != nil {
						return
					}
					if _, err := r.Refresh(ctx, j.id, j.force); err != nil && ctx.Err() == nil {
						slog.Warn("框架版本后台刷新失败", "id", j.id)
					}
				}
			})
		}
		defer close(jobs)
		for _, j := range pending {
			select {
			case jobs <- j:
			case <-ctx.Done():
				return
			}
		}
	})
	return wg.Wait
}
