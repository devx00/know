# Hardware and firmware types

Twenty-five entry types for recording what is learned about devices, the firmware they run and
what is found inside it. They are an example of a type set built for one subject, not part of
Know: nothing here is defined unless you run `apply.sh`.

```sh
know status            # knowd has to be reachable, and `user.name` set
./apply.sh             # defines what is missing; safe to run again
know types list
```

`apply.sh` needs `jq` and the `know` command on `PATH`. It tries the files in passes, because a
type can only be defined after the types it refers to.

## What is in it

| Group | Types |
| --- | --- |
| Makers and platforms | `oem`, `product-line`, `architecture`, `chipset`, `form-factor` |
| Devices | `device`, `unit`, `media`, `io`, `certification` |
| Software | `firmware`, `bootloader`, `os`, `os-version`, `software`, `file`, `service` |
| What was found | `vulnerability`, `credential`, `finding`, `tool`, `document` |
| Shared | `property`, `protocol`, `feature` |

Two distinctions carry most of the weight:

- **`device` against `unit`.** A `device` is a model as its maker sells it; a `unit` is one
  specimen somebody holds, with its serial number and what was done to it. What is true of the
  model belongs on the model, so that it is not recorded again for every specimen.
- **`finding` against the rest.** Everything else is a thing that exists. A `finding` is
  something learned by looking, with what it is about and the evidence for it. It is where
  device-specific knowledge goes, which keeps the shared entries generic.

`property` is the catch-all: a named value that several entries share, for what the other types
have no field for.

## It redefines `finding`

`finding` here is not the starter type of the same name. The starter one takes `observation` and
`evidence`; this one takes `finding`, what it is about, and the evidence. Knowd leaves a type
that already exists alone, so on an instance with the starter types `apply.sh` reports that
`finding` could not be defined and the other twenty-four are defined anyway. Decide which you
want before running it: rename this one in `25-finding.json`, or define it as a new version of
the existing type (`know types define`), which every earlier entry then has to satisfy.

## Writing your own

Each file is what `know types define` takes: a name, a description, a JSON Schema, and which
fields make an entry unique (`key`). A reference to another entry is a string field with
`"x-know-ref": "<type>"`, or `"*"` for a reference to an entry of any type; knowd checks that
what it names exists and indexes the link, which is what makes the graph and the wiki views
worth looking at. `know types show <name>` prints a defined type in the same shape.
