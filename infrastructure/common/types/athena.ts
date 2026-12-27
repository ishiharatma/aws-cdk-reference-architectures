
/** Athena settings for a workspace. */
export interface AthenaConfig {
    readonly createConfig?: AthenaCreateConfig;
}


/** Settings used when creating the Athena resources. */
export interface AthenaCreateConfig {
  readonly enabledQueryLogging: boolean;
}