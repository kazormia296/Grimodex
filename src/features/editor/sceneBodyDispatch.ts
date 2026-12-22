/** 本文の書込みを IPC に出さなかったことを表す、窓の中だけの値。成功でも失敗でもない。 */
export const SCENE_BODY_NOT_DISPATCHED = Symbol("scene body not dispatched");
export type SceneBodyNotDispatched = typeof SCENE_BODY_NOT_DISPATCHED;
/** 本文の書込みを今出してよいか。同期で答える。 */
export type CanDispatchSceneBody = () => boolean;
