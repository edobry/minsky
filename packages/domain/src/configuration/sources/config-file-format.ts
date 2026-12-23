/**
 * Config File Format
 *
 * JSON/YAML file parsing and format validation shared by the file-backed
 * configuration sources (user and project).
 */

import { readFileSync, existsSync } from "fs";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "../../errors/index";
import { parseJsonText, parseYamlText } from "../parse-config-text";

/** What the loader touches outside itself; tests pass their own. */
export interface ConfigFileDeps {
  readFileSync: (filePath: string) => string;
  existsSync: (filePath: string) => boolean;
  warn: (message: string) => void;
}

const defaultDeps: ConfigFileDeps = {
  readFileSync: (filePath) => readFileSync(filePath, "utf8") as string,
  existsSync,
  warn: (message) => log.warn(message),
};

/**
 * Load configuration from a specific file
 */
export function loadConfigFile(
  filePath: string,
  deps: ConfigFileDeps = defaultDeps
): Record<string, unknown> | null {
  try {
    const content = deps.readFileSync(filePath);
    const extension = filePath.split(".").pop()?.toLowerCase();

    switch (extension) {
      case "json":
        return parseJsonText(content) as Record<string, unknown>;

      case "yaml":
      case "yml":
        return parseYamlText(content, {
          onWarning: (warning) => deps.warn(`Warning: ${filePath}: ${warning}`),
        }) as Record<string, unknown>;

      default:
        deps.warn(`Warning: Unsupported config file format: ${extension}`);
        return null;
    }
  } catch (error) {
    deps.warn(
      `Warning: Failed to parse config file ${filePath}: ${getLoggableErrorSummary(error)}`
    );
    return null;
  }
}

/**
 * Validate configuration file format
 */
export function validateConfigFile(
  filePath: string,
  deps: ConfigFileDeps = defaultDeps
): {
  valid: boolean;
  error?: string;
  format?: string;
} {
  if (!deps.existsSync(filePath)) {
    return { valid: false, error: "File does not exist" };
  }

  try {
    const extension = filePath.split(".").pop()?.toLowerCase();

    if (!["json", "yaml", "yml"].includes(extension || "")) {
      return { valid: false, error: `Unsupported file format: ${extension}` };
    }

    const content = deps.readFileSync(filePath);

    switch (extension) {
      case "json":
        parseJsonText(content);
        return { valid: true, format: "json" };

      case "yaml":
      case "yml":
        parseYamlText(content);
        return { valid: true, format: "yaml" };

      default:
        return { valid: false, error: `Unknown format: ${extension}` };
    }
  } catch (error) {
    return {
      valid: false,
      error: `Parse error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
