import { CodexContextReadError } from "../context/codexContextReadError";

export class RelationPathSendError extends CodexContextReadError {
  constructor(override readonly notified = false) {
    super("Relation path could not be verified");
  }
}
