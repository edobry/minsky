/**
 * The reviewer's two read-only file tools, in a provider-neutral shape. The OpenAI tool
 * loop registers them as function tools; the Claude path serves them over MCP.
 */
export interface FileToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, unknown>;
      required: string[];
    };
  };
}

export const READ_FILE_TOOL = "read_file";
export const LIST_DIRECTORY_TOOL = "list_directory";

export const FILE_TOOL_DEFINITIONS: FileToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        'Read the content of a file from the PR\'s HEAD ref. Returns a JSON envelope: {"ok":true,"content":string,"truncated":boolean} for text, {"ok":true,"content":string,"truncated":false,"binary":true,"size":number} for binary (not decoded), {"ok":false,"error":"not_found"} when the file does not exist, or {"ok":false,"error":string} on other failures. Large files are returned one window at a time: the envelope then carries a "window" object {startLine,endLine,totalLines,nextOffset?} and the content begins with a "[Showing lines X-Y of Z...]" notice. When "window" is present you have NOT seen the whole file — call read_file again with offset=nextOffset to read on. See the system prompt for full envelope semantics.',
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Path to the file, relative to the repository root (e.g. src/foo/bar.ts)",
          },
          offset: {
            type: "integer",
            description:
              "1-based line number to start reading from. Omit to start at the beginning. Pass the nextOffset from a previous windowed result to continue reading a large file.",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_directory",
      description:
        'List immediate children of a directory at the PR\'s HEAD ref. Returns a JSON envelope: {"ok":true,"entries":[{"name":string,"type":"file"|"dir"|"symlink"|"submodule"},…]} on success, {"ok":false,"error":"not_found"} when the directory does not exist, or {"ok":false,"error":string} on other failures. See the system prompt for full envelope semantics.',
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description:
              'Path to the directory, relative to the repository root (e.g. src/foo). Use an empty string "" for the repository root.',
          },
        },
        required: ["path"],
      },
    },
  },
];
