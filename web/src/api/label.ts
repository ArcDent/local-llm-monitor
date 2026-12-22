import type { Instance } from './types';

/** 界面和提示里用的名字，没有设置显示名称时就是服务名。 */
export const labelOf = (instance: Pick<Instance, 'DisplayName' | 'Config'>) => instance.DisplayName || instance.Config.Name;
