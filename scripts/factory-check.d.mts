export function runFactorySelfCheck(opts?: {
  factoryPluginDir?: string;
  pstackPluginDir?: string;
}): {
  ok: boolean;
  factoryPluginDir: string;
  pstackPluginDir: string;
  checkedFactorySkills: number;
  checkedPstackSkills: number;
  errors: string[];
};
