export interface BuildProfile {
  name: string;
  slug: string;
  scheme: string;
  ios: {
    appId: number;
    bundleIdentifier: string;
  };
  android: {
    package: string;
  };
}

export interface ProfileOptions {
  profileDir?: string;
  appJsonPath?: string;
  easJsonPath?: string;
  dryRun?: boolean;
  backup?: boolean;
}

export interface ProfileInfo {
  name: string;
  profile: BuildProfile;
  active: boolean;
}

export interface DiffEntry {
  field: string;
  from: string;
  to: string;
  changed: boolean;
}

export interface ApplyResult {
  profileName: string;
  profile: BuildProfile;
  appJsonUpdated: boolean;
  easJsonUpdated: boolean;
  envUpdated: boolean;
  backedUp: boolean;
  dryRun: boolean;
  changes?: DiffEntry[];
}
