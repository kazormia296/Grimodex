import type { NapiBackendLike } from "../shared/ipcContract.js";
import type { MastraRoundTripInput } from "./mastraAgentLoader.js";

type NativeSend = NapiBackendLike["sendChatMessage"];
type Response = Awaited<ReturnType<MastraRoundTripInput["send"]>>;

/** 校閲の 1 往復用。鍵と所有情報は Mastra の request に含めない。 */
export function postEffectSend(
  backend: {
    sendPostEffectRequest(
      owner: string,
      sceneKey: string,
      ...args: Parameters<NativeSend>
    ): ReturnType<NativeSend>;
  },
  owner: string,
  sceneKey: string,
  settings: object,
  apiKey: string,
) {
  return async function send(request: object): Promise<Response> {
    const wire = await backend.sendPostEffectRequest(
      owner,
      sceneKey,
      request,
      settings,
      apiKey,
    );
    return JSON.parse(wire) as Response;
  };
}
