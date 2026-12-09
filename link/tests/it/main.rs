//! `know-link` against a stand-in `knowd`: in one process (`link`), as the binary (`cli`), and,
//! when asked for with `--ignored`, over the public relays (`network`).

mod cli;
mod fake_knowd;
mod harness;
mod link;
mod network;
