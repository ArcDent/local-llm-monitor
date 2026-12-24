import type { StrataFamily, StrataSpec } from '../../api/types';

/* Strata 控制包里的说明是英文。这里按系列和规格写中文，认不出的显示原文。 */
const FAMILIES: Record<string, string> = {
  qwen: 'Qwen 的 125B 专家模型，专家主要放在内存里。',
  swift: 'Qwen3.8-Flash-Next 的微调版，思考更短。',
  coder: '写代码用的精简版，只留一半专家，占内存更少。',
  unsloth: 'Unsloth 量化的 Qwen3.8-Flash-Next，1 到 8 位。',
  gyro: 'Qwen3.8-Flash-Next 的小体积版本，占内存更少，但更慢。',
  nvfp4: 'Qwen3.8-Flash-Next 的 4 位浮点版本，只支持 NVIDIA 显卡。',
  qwen36: 'Qwen 的 35B 专家模型，每次用 3B。',
  ornith: 'Ornith AI 的 35B 专家模型，每次用 3B，结构和 Qwen3.6 一样。',
  'hy4-flash': '腾讯的 220B 专家模型，每次用 12B，一部分从硬盘读。',
  'inkling-2-mini': 'Thinking Machines 的 26B 专家模型，每次用 3.4B。',
  'ling-3.2-air': 'inclusionAI 的 104B 专家模型，每次用 7.4B。',
  nemochonk: 'Mistral AI 的 95B 专家模型，每次用 6.7B，上下文最长 1M。',
  'qwen4-35b-a3b': 'Qwen 的 35B 专家模型，每次用 3B，可以开关思考。',
  glimmer: 'Meta 的 30B 稠密模型，上下文最长 1M。',
  deepseek41: 'DeepSeek 的专家模型，要 96 GB 以上内存才跑得快。',
};
const SPECS: Record<string, string> = {
  'coder/IQ1_M': '只有这一个规格',
  'gyro/Gyro-S': '最小，显存和内存合计约 28 GB', 'gyro/Gyro-M': '质量接近 3 位，显存和内存合计约 35 GB',
  'nvfp4/NVFP4': '质量最好', 'nvfp4/NVFP4-NVIDIA': 'NVIDIA 官方量化', 'nvfp4/NVFP4-QAD': 'NVIDIA 训练时量化的版本，准备时要在本机转换，约 20 到 40 分钟，另要 110 GB 硬盘',
  'hy4-flash/SQ-64': '适合 64 GB 内存', 'hy4-flash/SQ-96': '适合 96 GB 内存', 'hy4-flash/SQ-128': '适合 128 GB 内存，最接近原模型',
  'hy4-flash/Q4_K_M_MTP_Q8_0': '4 位，自带投机解码，适合 128 GB 内存', 'hy4-flash/Q4_K_M_MTP_Q8_0_Prune25': '4 位，裁掉四分之一专家，适合 96 GB 内存',
  'inkling-2-mini/SQ-20': '无损，适合 24 GB 显卡', 'inkling-2-mini/SQ-15': '适合 16 GB 以上显卡', 'inkling-2-mini/SQ-10': '最小，适合 12 GB 显卡',
  'ling-3.2-air/SQ-96': '只有这一个规格',
  'nemochonk/Ultra': '质量最好，显存和内存合计约 47 GB', 'nemochonk/Compact': '小一些，显存和内存合计约 40 GB',
  'nemochonk/CHiPS-Ultra': '和 Ultra 一样大，改过，减少拒答', 'nemochonk/CHiPS-Compact': '和 Compact 一样大，改过，减少拒答',
  'qwen4-35b-a3b/Compact': '最小，适合 12 到 16 GB 显卡', 'qwen4-35b-a3b/Balanced': '适合 24 GB 显卡', 'qwen4-35b-a3b/Ultra': '质量最好，适合 32 GB 以上显卡',
};

export const familyNote = (family: StrataFamily) => FAMILIES[family.id] ?? family.about;

/** 规格的一句话说明。没单独写过的从名称里读出位数和来源。 */
export function specNote(family: string, spec: Pick<StrataSpec, 'id' | 'about'>): string {
  const known = SPECS[`${family}/${spec.id}`];
  if (known) return known;
  const { id } = spec;
  const bits = /BF16/.test(id) ? '16 位，不量化' : /NVFP4/.test(id) ? '4 位浮点' : /(?:^|-)(?:IQ|Q|INT)(\d)/.exec(id)?.[1];
  if (!bits) return spec.about;
  return [
    /^\d$/.test(bits) ? `${bits} 位` : bits,
    id.startsWith('UD-') && 'Unsloth 量化', id.startsWith('INT4') && 'Meta 官方量化', id.startsWith('UkisAI') && 'Swift 微调版',
    /CHiPS|abliterated|Uncensored/.test(id) && '改过，减少拒答',
  ].filter(Boolean).join('，');
}

/** 许可证的名称和网址。官方写成「名称: 网址」。 */
export function licenseOf(family: StrataFamily): { name: string; url: string } | null {
  if (!family.license) return null;
  const [, name, url] = /^(.*?)(?::\s*(https:\/\/\S+))?$/.exec(family.license) ?? [];
  return { name: name || family.license, url: url ?? '' };
}
