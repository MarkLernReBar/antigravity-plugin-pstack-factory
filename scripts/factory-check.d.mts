export function runFactorySelfCheck(opts?: {
  factoryPluginDir?: string;
  pstackPluginDir?: string;
  requirePstack?: boolean;
}): {
  ok: boolean;
  pluginOk: boolean;
  pstackOk: boolean;
  factoryPluginDir: string;
  pstackPluginDir: string;
  checkedFactorySkills: number;
  checkedPstackSkills: number;
  errors: string[];
  pstackErrors: string[];
};
