pub mod cast;
pub mod cli;
pub mod connector;
pub mod error;
pub mod host;
pub mod http;
pub mod lan;
pub mod osutil;
pub mod schema;
pub mod secrets;
pub mod store;

pub use error::Error;

pub mod contract;
pub mod mcp;
pub mod process;
pub mod seat;
pub mod sink;
pub mod streaming;

pub mod receiver;

pub mod display;

pub mod doctor;

pub mod component_library;
