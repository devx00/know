//! The link endpoint of a Know instance.
//!
//! `know-link` runs beside `knowd` and connects the instance to other instances over iroh: an
//! instance is dialled by its public key, and the connection is direct where the network allows
//! it and relayed where it does not. See `docs/collaboration.md` for the design.

pub mod control;
pub mod daemon;
pub mod frame;
pub mod invite;
pub mod knowd;
pub mod net;
pub mod node;
pub mod peers;
pub mod proto;
pub mod state;
pub mod url;

pub use iroh::EndpointId as InstanceId;
