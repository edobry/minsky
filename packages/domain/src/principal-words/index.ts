/**
 * What a person typed in a chat, found by Minsky itself in the chat's file.
 *
 * - `readClaudeChat(chat, io)`: the lines of a chat's files, or null.
 * - `chatReader(chat, io)`: the same for a caller that looks again, reading only what was added.
 * - `readTypedMessages(lines)`: every message a person sent in one file.
 * - `findTypedWords(files, quote, after)`: the newest such message that holds a quote.
 */
export {
  chatReader,
  claudeChatFiles,
  machineChatFileIo,
  readClaudeChat,
  type ChatFileIo,
} from "./chat-file";
export {
  NUMBERED_KEPT,
  REPLIES_KEPT,
  findTypedWords,
  holdsNumberedItems,
  normalizeWords,
  numberMarksOf,
  readTypedMessages,
  type NumberMark,
  type TypedMessage,
  type WordsSearch,
} from "./typed-messages";
