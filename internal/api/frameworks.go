package api

import (
	"database/sql"
	"errors"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/framework"
)

func safeText(text string) string { return auth.ScrubText(framework.StripDownloadURLs(text)) }

func convert[T, U any](items []T, f func(T) U) []U {
	out := make([]U, len(items))
	for i, v := range items {
		out[i] = f(v)
	}
	return out
}

func versionOf(v framework.FrameworkVersion) object {
	return object{"id": v.ID, "framework": v.Framework, "version": safeText(v.Version), "install_kind": v.InstallKind, "state": v.ProbeStatus, "problem": safeText(v.ProbeError)}
}

func (s *Server) frameworks(r *http.Request, _ *key) (any, error) {
	versions, err := s.Registry.List(r.Context())
	return object{"frameworks": convert(versions, versionOf)}, err
}

func paramsOf(v framework.FrameworkVersion) []object {
	params := []object{}
	add := func(flag string, d framework.ParamDef, aliases []string) {
		params = append(params, object{"flag": flag, "aliases": aliases, "type": d.ValueType, "values": convert(d.EnumValues, safeText),
			"min": d.Min, "max": d.Max, "multiple": d.Variadic || d.Arity > 1, "repeatable": d.Repeatable,
			"editable": !d.Protected, "description": d.Description})
	}
	// 只列这个版本实际接受的写法。关闭开关的写法不是开启的别名。
	for _, flag := range slices.Sorted(maps.Keys(v.Capabilities)) {
		d := v.Capabilities[flag]
		aliases := []string{}
		if _, ok := v.Capabilities[d.Canonical]; ok {
			if flag != d.Canonical && slices.Contains(d.Aliases, flag) {
				continue
			}
			if flag == d.Canonical {
				for _, a := range d.Aliases {
					if _, ok := v.Capabilities[a]; ok {
						aliases = append(aliases, a)
					}
				}
			}
		}
		add(flag, d, aliases)
	}
	for _, f := range v.UnknownFlags {
		typ := "bool"
		if f.TakesValue {
			typ = "string"
		}
		add(f.Flag, framework.ParamDef{ValueType: typ, Description: f.Description}, []string{})
	}
	return params
}

func releaseOf(v framework.ReleaseInfo) object {
	var published any
	if ts, err := time.Parse(time.RFC3339, v.PublishedAt); err == nil {
		published = ts.UnixMilli()
	}
	var page string
	if u, err := url.Parse(v.HTMLURL); err == nil {
		u.User, u.RawQuery, u.Fragment = nil, "", ""
		page = u.String()
	}
	return object{"tag": safeText(v.Tag), "name": safeText(v.Name), "prerelease": v.Prerelease, "published_at": published, "html_url": page,
		"installable": v.Installable, "unavailable_reason": safeText(v.UnavailableReason), "recommended": v.Recommended,
		"components": v.Components, "wheel_summary": safeText(v.WheelSummary), "assets": convert(v.Assets, func(a framework.ReleaseAsset) object {
			return object{"id": a.ID, "name": safeText(a.Name), "size": a.Size, "digest": a.Digest, "has_digest": a.HasDigest,
				"backend": a.Backend, "recommended": a.Recommended, "recommend_reason": safeText(a.RecommendReason), "companion_asset": a.CompanionAsset,
				"total_size": a.TotalSize, "installable": a.Installable, "unavailable_reason": safeText(a.UnavailableReason)}
		})}
}

func (s *Server) framework(r *http.Request, _ *key) (any, error) {
	ctx, id, q := r.Context(), r.PathValue("id"), r.URL.Query()
	switch r.Pattern {
	case "POST /api/v1/frameworks":
		var in framework.RegisterRequest
		if err := input(r, &in); err != nil {
			return nil, err
		}
		v, err := s.Registry.RegisterVersion(ctx, in)
		return versionOf(v), err
	case "GET /api/v1/frameworks/{id}":
		v, err := s.Registry.Get(ctx, id)
		out := versionOf(v)
		out["binary_path"], out["install_root"], out["params"] = safeText(v.BinaryPath), safeText(v.InstallRoot), paramsOf(v)
		return out, err
	case "POST /api/v1/frameworks/{id}/refresh":
		var in struct {
			Force bool `json:"force"`
		}
		if err := decode(r, &in, true); err != nil {
			return nil, err
		}
		d, err := s.Registry.Refresh(ctx, id, in.Force)
		out := versionOf(d.Version)
		out["added_flags"], out["removed_flags"] = convert(d.AddedFlags, safeText), convert(d.RemovedFlags, safeText)
		return out, err
	case "DELETE /api/v1/frameworks/{id}":
		err := s.Registry.Remove(ctx, id)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, conflict(safeText(err.Error()) + "，请解除占用后重试")
		}
		return nil, err
	case "GET /api/v1/frameworks/installed":
		d, err := s.Discoverer.ScanFor(ctx, q.Get("framework"))
		items := []object{}
		for _, v := range d.Candidates {
			if !v.Registered {
				items = append(items, object{"framework": v.Framework, "install_kind": v.InstallKind, "install_root": safeText(v.InstallRoot),
					"binary_path": safeText(v.BinaryPath), "lib_paths": convert(v.LibPaths, safeText), "version": safeText(v.Version)})
			}
		}
		return object{"candidates": items, "truncated": d.Truncated}, err
	case "GET /api/v1/frameworks/releases":
		v, err := s.Downloader.ReleasesFor(ctx, q.Get("framework"), q.Get("refresh") == "true")
		return object{"framework": v.Framework, "cached": v.Cached, "fetched_at": v.FetchedAt, "index_presets": append([]framework.IndexPreset{}, v.IndexPresets...), "releases": convert(v.Releases, releaseOf)}, err
	case "POST /api/v1/frameworks/downloads":
		var in framework.DownloadRequest
		if err := input(r, &in); err != nil {
			return nil, err
		}
		j, err := s.Downloader.StartFor(ctx, in)
		return accepted(downloadTask(j)), err
	}
	var v framework.FrameworkDirInfo
	var err error
	if r.Method == "PUT" {
		var in struct {
			Dir *string `json:"dir"`
		}
		if input(r, &in) != nil || in.Dir == nil {
			return nil, badBody
		}
		v, err = s.FrameworksDir.Set(ctx, *in.Dir)
	} else {
		v, err = s.FrameworksDir.Get(ctx)
	}
	return object{"dir": safeText(v.Dir), "default_dir": safeText(v.DefaultDir)}, err
}
