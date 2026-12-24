import { CodexContextReadError } from "../context/codexContextReadError";

export class RelationPathSendError extends CodexContextReadError {
  constructor() {
    super("Relation path could not be verified");
  }
}
