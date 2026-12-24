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
    # 有些系列即便指定 Hugging Face 也会在失败后尝试 ModelScope。
    def check_source(event, values):
        if event == "urllib.Request":
            host = urlsplit(values[0]).hostname or ""
            if host.endswith(("modelscope.cn", "modelscope.ai")):
                raise OSError("只允许从 Hugging Face 或 hf-mirror 下载模型权重")

    sys.addaudithook(check_source)
    sys.argv = args
    runpy.run_path(args[0], run_name="__main__")


def placement(row):
    verdict = row.mem_verdict or row.verdict
    # 控制包会把显存太少的卡排除，随后仅按内存给出 fits。
    if not row.need_vram_gb or not row.offered:
        verdict = "no"
    return dict(verdict=verdict if verdict in ("fits", "slower") else "no",
                vram_bytes=round(row.need_vram_gb * 2**30), ram_bytes=round(row.need_ram_gb * 2**30),
                disk_read_bytes=round(row.spill_gb * 2**30))


def fit(cat, hw, rows):
    cfg = args["config"]
    for r in rows:
        if cfg.get("custom"):
            if (r.family, r.model) != (cfg.get("base_family"), cfg.get("base_model")):
                continue
        elif r.id != cfg["tag"] and cat.model_name_of(r.family, r.model) != cfg["name"]:
            continue
        # 部分系列的缓存含固定开销，用两档之差算每个 token 的增量。
        kv = cat.kv_gb(131072, family=r.family) - cat.kv_gb(65536, family=r.family)
        return dict(known=True, family=r.family, model=r.model, kv_bytes_per_token=round(kv * 1e9 / 65536),
                    contexts=cat.contexts_for(r.family, r.model), default_context=cat.max_context(r.family, r.model, hw),
                    **placement(r))
    return {"known": False}


def models(cat, hw, rows):
    from strata_control import custom_models
    from strata_control.models import INKLING_ARCHS
    s = cat.strata.setup_module()
    defs = dict(cat.tables()[1])
    shapes = {}
    for key, value in vars(s).items():
        if (key == "FAMILIES" or key.endswith("_FAMILIES")) and isinstance(value, dict):
            defs.update(value)
        if key.endswith("_family") and hasattr(value, "SHAPE"):
            shapes[value.FAMILY] = value.SHAPE
    families, specs, problems = {}, [], []
    for r in rows:
        if not r.offered:
            continue
        try:
            f = r.family
            d = defs[f]
            shape = d.get("shape") or shapes.get(f, "")
            if f not in families:
                families[f] = dict(id=f, title=r.family_title, by=d.get("by", ""), about=d.get("about", ""),
                                   license=d.get("license") or "", engine_shape=shape, engine_ready=not shape,
                                   engine_bytes=0, contexts=cat.contexts_for(f, r.model),
                                   default_context=cat.max_context(f, r.model, hw), models=[])
            if d.get("ready") and s.MODELS[r.model].get("license"):
                families[f]["license"] += f'{r.model}: {s.MODELS[r.model]["license"]}\n'
            size = round(r.download_gb * 1e9)
            arch = d.get("arch", "qwen4exp")
            if f == s.hy4_gguf.FAMILY and s.hy4_gguf.is_build(r.model):
                arch, shape = "hy_v4_flash", ""
            families[f]["models"].append(dict(id=r.model, about=r.about, credit=r.credit, download_bytes=size,
                                               recommended=r.recommended, vision=r.images, experimental=r.experimental,
                                               engine_shape=shape, **placement(r)))
            archs = sorted(INKLING_ARCHS) if arch in INKLING_ARCHS else [arch]
            specs.append(dict(family=f, model=r.model, title=r.title, shape=shape, tag=r.id, size=size,
                              archs=archs if f in custom_models.SUPPORTED_FAMILIES else []))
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
    rows = [r for r in cat.rows(hw) if not r.custom]
    if command == "fit":
        return fit(cat, hw, rows)
    result = models(cat, hw, rows)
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
