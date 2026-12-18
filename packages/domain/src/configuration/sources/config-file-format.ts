/**
 * Config File Format
 *
 * JSON/YAML file parsing and format validation shared by the file-backed
 * configuration sources (user and project).
 */

import { readFileSync, existsSync } from "fs";
import { parse } from "yaml";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "../../errors/index";

/**
 * Load configuration from a specific file
 */
export function loadConfigFile(filePath: string): Record<string, unknown> | null {
  try {
    const content = readFileSync(filePath, "utf8") as string;
    const extension = filePath.split(".").pop()?.toLowerCase();

    switch (extension) {
      case "json":
        return JSON.parse(content);

      case "yaml":
      case "yml":
        return parse(content);

      default:
        log.warn(`Warning: Unsupported config file format: ${extension}`);
        return null;
    }
  } catch (error) {
    log.warn(`Warning: Failed to parse config file ${filePath}: ${getLoggableErrorSummary(error)}`);
    return null;
  }
}

/**
 * Validate configuration file format
 */
export function validateConfigFile(filePath: string): {
  valid: boolean;
  error?: string;
  format?: string;
} {
  if (!existsSync(filePath)) {
    return { valid: false, error: "File does not exist" };
  }

  try {
    const extension = filePath.split(".").pop()?.toLowerCase();

    if (!["json", "yaml", "yml"].includes(extension || "")) {
      return { valid: false, error: `Unsupported file format: ${extension}` };
    }

    const content = readFileSync(filePath, "utf8") as string;

    switch (extension) {
      case "json":
        JSON.parse(content);
        return { valid: true, format: "json" };

      case "yaml":
      case "yml":
        parse(content);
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
