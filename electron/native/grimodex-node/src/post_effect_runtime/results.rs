use napi_derive::napi;

#[napi(object)]
#[derive(Debug)]
pub struct SavedPostEffectScene {
    pub saved_count: u32,
    pub filtered: bool,
}
