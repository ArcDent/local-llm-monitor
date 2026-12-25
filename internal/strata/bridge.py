import contextlib
import json
import os
import runpy
import sys
from urllib.parse import urlsplit

os.umask(0o077)
sys.dont_write_bytecode = True
sys.path.insert(0, os.getcwd())
command, args = sys.argv[1], json.loads(sys.argv[2])


def setup():
    from contextvars import ContextVar
    from urllib import request

    mirror = os.environ.get("HF_ENDPOINT") == "https://hf-mirror.com"
    redirect = ContextVar("redirect", default=None)
    if mirror:
        # 控制包按原地址查固定版本和摘要，直到发出请求才换域名。重定向由下载站决定。
        original = request.OpenerDirector.open

        def open_mirror(opener, fullurl, *a, **kw):
            req = request.Request(fullurl) if isinstance(fullurl, str) else fullurl
            redirected = hasattr(req, "redirect_dict")
            url = urlsplit(req.full_url)
            if not redirected and url.hostname == "huggingface.co":
                req.full_url = url._replace(netloc="hf-mirror.com").geturl()
            token = redirect.set(req.full_url if redirected else None)
            try:
                return original(opener, req, *a, **kw)
            finally:
                redirect.reset(token)

        request.OpenerDirector.open = open_mirror

    # 有些系列即便指定 Hugging Face 也会在失败后尝试 ModelScope。
    def check_source(event, values):
        if event == "urllib.Request":
            host = urlsplit(values[0]).hostname or ""
            if host.endswith(("modelscope.cn", "modelscope.ai")):
                raise OSError("只允许从 Hugging Face 或 hf-mirror 下载模型权重")
            if mirror and host == "huggingface.co" and redirect.get() != values[0]:
                raise OSError("已选择 hf-mirror，不能直接连接 huggingface.co，请检查下载来源")

    sys.addaudithook(check_source)
    sys.argv = args
    runpy.run_path(args[0], run_name="__main__")


def placement(cat, hw, row):
    verdict = row.mem_verdict or row.verdict
    vram, ram, disk = row.need_vram_gb, row.need_ram_gb, row.spill_gb
    unit = 2**30
    cap_vram = False
    cards = cat.strata.engine_gpus(hw)
    primary = max((g["vram_gb"] for g in cards), default=0)
    size = cat.strata.own_size(row.family, row.model) or {}
    for name in ("glimmer", "nemochonk", "dsv41", "ling32", "qwen4", "inkling", "hy4"):
        if not size.get(name):
            continue
        if row.custom:
            from strata_control import custom_models
            p = custom_models.fit_placement(args["config"], primary, hw["ram_gb"])
            unified = False
        else:
            detail = getattr(cat.strata, name + "_fit_row")(row.model, hw["ram_gb"], cards)
            if not detail or (name not in ("inkling", "hy4") and detail.get("feasible") is None):
                return None
            if detail.get("feasible") is False:
                verdict = "no"
            p = detail.get("placement")
            unified = detail.get("unified")
        if not p:
            break
        vram, ram, disk = p["vram_gb"], p["ram_gb"], p.get("ssd_gb", 0)
        # 这三个系列用十进制 GB，独立显卡的分配结果没有计入常驻部分。
        if name in ("hy4", "inkling", "ling32"):
            unit = 1e9
        if name == "hy4" and not unified:
            from strata_control import hy4_fit
            ctx = hy4_fit.DEFAULT_CONTEXT if row.custom else detail["context"]
            dense = hy4_fit.BUILDS[row.model]["dense_gb"]
            if ctx > hy4_fit.AUTHOR_CONTEXT:
                plan = hy4_fit.engine_plan(primary, ctx, dense)
                vram += plan["trunk_gb"] + plan["reserve_gb"]
            else:
                vram += dense + hy4_fit.non_expert_gb(ctx)
        elif name == "inkling" and not unified:
            from strata_control import inkling_fit
            vram += inkling_fit.dense_gb_for(row.model) + inkling_fit.non_expert_gb(
                vision=not row.custom and primary > 12.5, fp8_kv=p["kv_dtype"] == "fp8",
                hybrid=not p["full_vram"], host_offload_global_kv=p["kv_offload"] == "on")
            ram += p["host_kv_gb"]
        elif name == "ling32":
            from strata_control import ling32_fit
            backend = detail["backend"]
            plan = ling32_fit.plan(primary, hw["ram_gb"], unified=unified, backend=backend, vision=True,
                                   vision_device="cpu" if backend == "sycl" else "auto")
            vram, ram, disk = plan["vram_total_planned"], plan["ram_total_planned"], plan["ssd_bytes"]
            unit = 1
        # 专家显存只精确到 0.01 GB；Qwen4 混合模式已把放不下的部分算进内存。
        if name in ("hy4", "inkling") and not unified:
            cap_vram = p["vram_gb"] > 0
        elif name == "qwen4":
            cap_vram = (p if row.custom else detail).get("mode") == "hybrid"
        break
    vram_bytes = vram * unit
    if cap_vram:
        vram_bytes = min(vram_bytes, primary * 2**30)
    # 自定义行沿用基础规格的结论，另按实际文件大小核对容量。
    if row.custom and (vram_bytes > primary * 2**30 or ram * unit > hw["ram_gb"] * 2**30):
        verdict = "no"
    # 控制包会把显存太少的卡排除，随后仅按内存给出 fits。
    if not vram or not cards or not row.offered:
        verdict = "no"
    return dict(verdict=verdict if verdict in ("fits", "slower") else "no",
                vram_bytes=round(vram_bytes), ram_bytes=round(ram * unit), disk_read_bytes=round(disk * unit))


def fit(cat, hw, rows):
    cfg = args["config"]
    s = cat.strata.setup_module()
    for r in rows:
        if r.custom != bool(cfg.get("custom")):
            continue
        if r.custom:
            if r.id != cfg["tag"] or (r.family, r.model) != (cfg.get("base_family"), cfg.get("base_model")):
                continue
            if not r.custom_bytes or r.custom_bytes != cfg.get("custom_bytes"):
                return {"known": False}
        elif r.id != cfg["tag"] and cat.model_name_of(r.family, r.model) != cfg["name"]:
            continue
        usage = placement(cat, hw, r)
        if not usage:
            return {"known": False}
        if r.family in s.OWN_PATH_FAMILIES:
            from strata_control import own_path_fit
            rule = (cat.strata.own_size(r.family, r.model) or {}).get("context_fit")
            if not rule:
                return {"known": False}
            vram = hw["gpus"][0]["vram_gb"]
            contexts = s.own_path_contexts()
            default = own_path_fit.recommended(rule, vram, contexts)
            kv = rule["bytes_per_token"]
            usage["vram_bytes"] = max(usage["vram_bytes"], round(own_path_fit.need_gib(rule, default) * 2**30))
            if not own_path_fit.fits(rule, vram, default):
                usage["verdict"] = "no"
        else:
            # 部分系列的缓存含固定开销，用两档之差算每个 token 的增量。
            kv = round((cat.kv_gb(131072, family=r.family) - cat.kv_gb(65536, family=r.family)) * 1e9 / 65536)
            contexts, default = cat.contexts_for(r.family, r.model), cat.max_context(r.family, r.model, hw)
        if not kv or not default:
            return {"known": False}
        return dict(known=True, family=r.family, model=r.model, kv_bytes_per_token=kv,
                    contexts=contexts, default_context=default, **usage)
    return {"known": False}


def pinned(s, sets, modules, family, model, d):
    # 每个必需位置只下载首选分片；其余候选供扫描已有权重使用。
    if slots := sets.get((family, model)):
        return all(slot["pins"][0]["sha"] for slot in slots if not slot["optional"])
    if d.get("ready"):
        return all(file[-1] for file in s.ready_files(model))
    if d.get("hf") and d.get("file"):
        base = s.model_hf(d, model)
        return all((s.file_pin(base + s.model_file(d, model, i)) or (0, None))[1]
                   for i in range(1, s.model_shards(d, model) + 1))
    mod = modules.get(family)
    return hasattr(mod, "sha256_of") and all(mod.sha256_of(n) for n in mod.files_of(model, vision=False))


def models(cat, hw, rows):
    from strata_control import custom_models, model_scan
    from strata_control.models import INKLING_ARCHS
    s = cat.strata.setup_module()
    defs = dict(cat.tables()[1])
    sets = {(b["family"], b["model"]): b["slots"] for b in model_scan.build_sets(s)}
    modules = {}
    for key, value in vars(s).items():
        if (key == "FAMILIES" or key.endswith("_FAMILIES")) and isinstance(value, dict):
            defs.update(value)
        if key.endswith("_family") and hasattr(value, "SHAPE"):
            modules[value.FAMILY] = value
    families, specs, problems = {}, [], []
    for r in rows:
        if not r.offered:
            continue
        try:
            f = r.family
            d = defs[f]
            shape = d.get("shape") or getattr(modules.get(f), "SHAPE", "")
            online = pinned(s, sets, modules, f, r.model, d)
            reason = {} if online else {"online_reason": "这个规格的必需分片缺少官方摘要，不能在线准备。请指定已有权重。"}
            if f not in families:
                families[f] = dict(id=f, title=r.family_title, by=d.get("by", ""), about=d.get("about", ""),
                                   license=d.get("license") or "", engine_shape=shape, engine_ready=not shape,
                                   engine_bytes=0, contexts=s.own_path_contexts() if f in s.OWN_PATH_FAMILIES else cat.contexts_for(f, r.model),
                                   default_context=cat.max_context(f, r.model, hw), models=[])
            if d.get("ready") and s.MODELS[r.model].get("license"):
                families[f]["license"] += f'{r.model}: {s.MODELS[r.model]["license"]}\n'
            size = round(r.download_gb * 1e9)
            arch = d.get("arch", "qwen4exp")
            if f == s.hy4_gguf.FAMILY and s.hy4_gguf.is_build(r.model):
                arch, shape = "hy_v4_flash", ""
            families[f]["models"].append(dict(id=r.model, about=r.about, credit=r.credit, download_bytes=size,
                                               recommended=r.recommended, vision=r.images, experimental=r.experimental,
                                               engine_shape=shape, online=online, **reason, **(placement(cat, hw, r) or {"verdict":"no"})))
            archs = sorted(INKLING_ARCHS) if arch in INKLING_ARCHS else [arch]
            specs.append(dict(family=f, model=r.model, title=r.title, shape=shape, tag=r.id, size=size,
                              archs=archs if f in custom_models.SUPPORTED_FAMILIES else [], **reason))
        except Exception as exc:
            problems.append(f"{r.family} {r.model}: {exc}")
    return dict(families=list(families.values()), specs=specs, problems=problems)


def scan(path, setup_module):
    from strata_control import model_scan
    registry = model_scan.Registry(setup_module)

    def read(folder):
        return model_scan.scan(folder, verify="size", setup=setup_module, registry=registry)

    root = read(path)
    choices = root.get("choices")
    folders = (read(p) for p in choices) if choices else [root]
    return [{k: row[k] for k in ("kind", "files", "builds", "problems")} for row in folders]


def main():
    from strata_cli.launch.catalog import Catalog
    hw = args["hardware"]
    cat = Catalog(src=os.getcwd(), root=os.environ["STRATA_INSTALL_DIR"], hardware=hw)
    rows = cat.rows(hw)
    if command == "fit":
        return fit(cat, hw, rows)
    result = models(cat, hw, (r for r in rows if not r.custom))
    if command == "scan":
        if not result["specs"] and result["problems"]:
            return {"error": result["problems"][0]}
        return dict(specs=result["specs"], folders=scan(args["path"], cat.strata.setup_module()))
    return result


if command == "setup":
    setup()
else:
    try:
        with contextlib.redirect_stdout(sys.stderr):
            result = main()
        print(json.dumps(result, allow_nan=False))
    except Exception as exc:
        print(json.dumps({"error": str(exc)}))
