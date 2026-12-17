/**
 * User Configuration Source
 *
 * Loads configuration from user-level configuration files stored in the user's
 * home directory following XDG base directory specifications.
 */

import { existsSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { log } from "@minsky/shared/logger";
import type { LoadedProjectConfigFile } from "./project";
import { loadConfigFile, validateConfigFile } from "./config-file-format";

/**
 * User configuration file locations
 */
export const userConfigFiles = [
  "config.yaml",
  "config.yml",
  "config.json",
  "local.yaml",
  "local.yml",
  "local.json",
] as const;

/**
 * Get user configuration directory following XDG standards
 */
export function getUserConfigDir(): string {
  const xdgConfigHome = process.env.XDG_CONFIG_HOME;
  if (xdgConfigHome) {
    return join(xdgConfigHome, "minsky");
  }

  return join(homedir(), ".config", "minsky");
}

/**
 * Load user configuration from available files
 */
export function loadUserConfiguration(): Record<string, unknown> {
  const userConfigDir = getUserConfigDir();

  // Try each configuration file in order
  for (const configFile of userConfigFiles) {
    const configPath = join(userConfigDir, configFile);

    if (existsSync(configPath)) {
      try {
        const config = loadConfigFile(configPath);
        if (config) {
          return config;
        }
      } catch (error) {
        // Log warning but continue to next file
        log.warn(
          `Warning: Failed to load user config from ${configPath}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  return {};
}

/**
 * Get user configuration with metadata
 */
export function getUserConfiguration(): {
  config: Record<string, unknown>;
  metadata: {
    configDir: string;
    configFile: string | null;
    configFiles: LoadedProjectConfigFile[];
    searchedPaths: string[];
  };
} {
  const configDir = getUserConfigDir();
  const searchedPaths: string[] = [];
  // mt#5033: per-key file provenance. This source stops at the first file it
  // finds, so `configFile` is already accurate here and this list always has at
  // most one entry — emitted anyway so every file-backed source exposes the same
  // contract, and so a future change that merges user files cannot silently
  // reintroduce the misattribution the project source had.
  const configFiles: LoadedProjectConfigFile[] = [];
  let configFile: string | null = null;
  let config: Record<string, unknown> = {};

  // Try each configuration file and track searched paths
  for (const relativeConfigFile of userConfigFiles) {
    const configPath = join(configDir, relativeConfigFile);
    searchedPaths.push(configPath);

    if (existsSync(configPath)) {
      try {
        const loadedConfig = loadConfigFile(configPath);
        if (loadedConfig) {
          config = loadedConfig;
          configFile = configPath;
          configFiles.push({ path: configPath, topLevelKeys: Object.keys(loadedConfig) });
          break;
        }
      } catch (error) {
        // Continue searching
      }
    }
  }

  return {
    config,
    metadata: {
      configDir,
      configFile,
      configFiles,
      searchedPaths,
    },
  };
}

/**
 * Check if user configuration directory exists
 */
export function userConfigDirExists(): boolean {
  return existsSync(getUserConfigDir());
}

/**
 * Validate user configuration file format
 */
export const validateUserConfigFile = validateConfigFile;

/**
 * Create user configuration directory if it doesn't exist
 */
export function ensureUserConfigDir(): string {
  const configDir = getUserConfigDir();

  try {
    const fs = require("fs");
    fs.mkdirSync(configDir, { recursive: true });
  } catch (error) {
    log.warn(
      `Warning: Failed to create user config directory ${configDir}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  return configDir;
}

/**
 * Create a user configuration file with default content
 */
export function createUserConfigFile(
  config: Record<string, unknown>,
  format: "json" | "yaml" = "yaml"
): string {
  const configDir = ensureUserConfigDir();
  const fileName = format === "json" ? "config.json" : "config.yaml";
  const filePath = join(configDir, fileName);

  let _content: string;

  if (format === "json") {
    _content = JSON.stringify(config, null, 2);
  } else {
    // Convert to YAML (simple implementation)
    _content = `# Minsky User Configuration
# This file contains your personal configuration settings
# It is stored in your user profile and not shared with others

${objectToYaml(config)}`;
  }

  return filePath;
}

/**
 * Simple object to YAML converter (basic implementation)
 */
function objectToYaml(obj: Record<string, unknown>, indent: number = 0): string {
  const spaces = " ".repeat(indent);
  let result = "";

  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) {
      continue;
    }

    if (typeof value === "object" && !Array.isArray(value)) {
      result += `${spaces}${key}:\n`;
      result += objectToYaml(value as Record<string, unknown>, indent + 2);
    } else if (Array.isArray(value)) {
      result += `${spaces}${key}:\n`;
      for (const item of value) {
        if (typeof item === "object" && item !== null) {
          result += `${spaces}  - `;
          result += objectToYaml(item as Record<string, unknown>, indent + 4).replace(/^\s+/, "");
        } else {
          result += `${spaces}  - ${JSON.stringify(item)}\n`;
        }
      }
    } else {
      result += `${spaces}${key}: ${JSON.stringify(value)}\n`;
    }
  }

  return result;
}

/**
 * Configuration source metadata
 */
export const userSourceMetadata = {
  name: "user",
  description: "User-level configuration files",
  priority: 50, // Medium priority
  required: false,
} as const;
