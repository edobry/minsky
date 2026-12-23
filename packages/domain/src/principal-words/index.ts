/**
 * What a person typed in a chat, found by Minsky itself in the chat's file.
 *
 * - `readClaudeChat(chat, io)`: the lines of a chat's files, or null.
 * - `readTypedMessages(lines)`: every message a person sent in one file.
 * - `findTypedWords(files, quote, after)`: the newest such message that holds a quote.
 */
export { claudeChatFiles, machineChatFileIo, readClaudeChat, type ChatFileIo } from "./chat-file";
export {
  REPLIES_KEPT,
  findTypedWords,
  normalizeWords,
  readTypedMessages,
  type TypedMessage,
  type WordsSearch,
} from "./typed-messages";
