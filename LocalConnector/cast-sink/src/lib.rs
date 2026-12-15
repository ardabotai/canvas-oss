pub mod adapt;
pub mod app;
pub mod backpressure;
pub mod encoder;
pub mod local;
pub mod media;
pub mod recovery;
pub mod transport;
pub type Result<T> = std::result::Result<T, &'static str>;
