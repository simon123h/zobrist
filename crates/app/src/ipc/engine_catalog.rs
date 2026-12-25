//! Reviewed engine packages from tagged GitHub releases.

use std::fs::{self, File};
use std::io::{self, Read, Seek as _, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use ts_rs::TS;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
use url::Url;
use zobrist_store::PendingWrite;

use super::{EngineEntry, engines};

/// Projects with reviewed releases.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
pub enum CatalogEngine {
    /// Stockfish.
    Stockfish,
    /// Leela Chess Zero.
    Lc0,
    /// Reckless.
    Reckless,
    /// `PlentyChess`.
    PlentyChess,
    /// pawnocchio.
    Pawnocchio,
    /// Coda.
    Coda,
    /// Hobbes.
    Hobbes,
    /// Viridithas.
    Viridithas,
    /// Crownd.
    Crownd,
    /// Cinder.
    Cinder,
    /// Stormphrax.
    Stormphrax,
    /// Berserk.
    Berserk,
}

/// Only a project and a compatible build can be requested by the view.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
pub enum EngineVariant {
    /// Stockfish selects CPU instructions at startup.
    Universal,
    /// The oneDNN CPU backend.
    Dnnl,
    /// NVIDIA CUDA with the runtime libraries.
    Cuda12,
    /// CPU build for the current platform.
    Cpu,
    /// Apple's Metal backend.
    Metal,
}

/// The reviewed release and compatible downloads for the current host.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct EngineOffer {
    engine: CatalogEngine,
    name: &'static str,
    version: &'static str,
    platform: String,
    source: String,
    builds: Vec<EngineBuild>,
    installed: Option<InstalledRelease>,
}

#[derive(Debug, PartialEq, Eq, Serialize, TS)]
struct InstalledRelease {
    path: PathBuf,
    variant: EngineVariant,
    version: &'static str,
    update: bool,
}

#[derive(Debug, PartialEq, Eq, Serialize, TS)]
struct EngineBuild {
    variant: EngineVariant,
    bytes: u32,
}

/// A metadata check never authorizes a download.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct ReleaseCheck {
    engine: CatalogEngine,
    latest: Result<String, &'static str>,
}

struct Package {
    engine: CatalogEngine,
    version: &'static str,
    variant: EngineVariant,
    os: &'static str,
    arch: &'static str,
    file: &'static str,
    bytes: u32,
    digest: &'static str,
    program: &'static str,
    files: &'static [Member],
    /// The archive that holds the network, when the build itself comes without one.
    network: Option<NetworkArchive>,
}

#[derive(Clone, Copy)]
struct NetworkArchive {
    file: &'static str,
    bytes: u32,
    digest: &'static str,
}

struct Member {
    name: &'static str,
    bytes: u32,
    digest: &'static str,
}

const PROJECTS: [CatalogEngine; 12] = [
    CatalogEngine::Stockfish,
    CatalogEngine::Lc0,
    CatalogEngine::Reckless,
    CatalogEngine::PlentyChess,
    CatalogEngine::Pawnocchio,
    CatalogEngine::Coda,
    CatalogEngine::Hobbes,
    CatalogEngine::Viridithas,
    CatalogEngine::Crownd,
    CatalogEngine::Cinder,
    CatalogEngine::Stormphrax,
    CatalogEngine::Berserk,
];
const INCOMPATIBLE: &str = "Zobrist has no checked version of this engine for this computer. Use Add engine… to add a UCI program yourself.";
const CORRUPT: &str = "Engine files did not match the reviewed release. Check the files and retry.";
const NETWORK: &str = "Could not download the official release. Check your connection and retry.";

const PACKAGES: &[Package] = &[
    Package {
        engine: CatalogEngine::Stockfish,
        version: "19",
        variant: EngineVariant::Universal,
        os: "linux",
        arch: "aarch64",
        file: "stockfish-linux-arm64-universal.tar.gz",
        bytes: 80_181_250,
        digest: "fe26cfd1d9db4c8af3d21e24d9ff34cacb31c1f940085a7583da11796f2bac01",
        program: "stockfish-linux-arm64-universal",
        files: &[Member {
            name: "stockfish/stockfish-linux-arm64-universal",
            bytes: 100_531_200,
            digest: "bb6599ef38b7a4ae79200a601c40e81a854219a49dba78b1110e7eb4620609bf",
        }],
        network: None,
    },
    Package {
        engine: CatalogEngine::Stockfish,
        version: "19",
        variant: EngineVariant::Universal,
        os: "linux",
        arch: "x86_64",
        file: "stockfish-linux-x86-64-universal.tar.gz",
        bytes: 81_388_977,
        digest: "9defc0d4e55d49c65a6d042f3e571a39fcea499ade6dbe741b53b8c65e03611f",
        program: "stockfish-linux-x86-64-universal",
        files: &[Member {
            name: "stockfish/stockfish-linux-x86-64-universal",
            bytes: 103_153_472,
            digest: "0f83d24cc46d2c66c60f16001af5444873bc112b7d028594513426894c12da19",
        }],
        network: None,
    },
    Package {
        engine: CatalogEngine::Stockfish,
        version: "19",
        variant: EngineVariant::Universal,
        os: "macos",
        arch: "universal",
        file: "stockfish-macos-universal.tar.gz",
        bytes: 82_323_876,
        digest: "a1f0e3bcc5a6927a11fe6fc8e54a779754645f3c2bae2cf13420fd1957adaa77",
        program: "stockfish-macos-universal",
        files: &[Member {
            name: "stockfish/stockfish-macos-universal",
            bytes: 105_458_632,
            digest: "8eed61129d1493c5d1f2fd9323f0c54c47ac49319911fbde18c6b9c87e8b13c5",
        }],
        network: None,
    },
    Package {
        engine: CatalogEngine::Stockfish,
        version: "19",
        variant: EngineVariant::Universal,
        os: "windows",
        arch: "aarch64",
        file: "stockfish-windows-arm64-universal.zip",
        bytes: 80_190_536,
        digest: "8372ad3f0d7276deb2c70f801f541ec7db463219fc6d9c7592864e542aa4f401",
        program: "stockfish-windows-arm64-universal.exe",
        files: &[Member {
            name: "stockfish/stockfish-windows-arm64-universal.exe",
            bytes: 100_303_360,
            digest: "3b5881df3d6f92817cf6664a6a18a473b50d424c71a1247fe4268090db281413",
        }],
        network: None,
    },
    Package {
        engine: CatalogEngine::Stockfish,
        version: "19",
        variant: EngineVariant::Universal,
        os: "windows",
        arch: "x86_64",
        file: "stockfish-windows-x86-64-universal.zip",
        bytes: 81_431_614,
        digest: "3c8bf1f9ea66a09350a40df4f632288285ac206d99f33ab5842c408fc30b48a7",
        program: "stockfish-windows-x86-64-universal.exe",
        files: &[Member {
            name: "stockfish/stockfish-windows-x86-64-universal.exe",
            bytes: 103_046_300,
            digest: "45bc8e4969147db9c2eb533810637994619bff0eacc81ccfd9854394901bcbd0",
        }],
        network: None,
    },
    Package {
        engine: CatalogEngine::Lc0,
        version: "0.32.1",
        variant: EngineVariant::Dnnl,
        os: "windows",
        arch: "x86_64",
        file: "lc0-v0.32.1-windows-cpu-dnnl.zip",
        bytes: 24_001_097,
        digest: "b9cfcfbd3dabffbfd452f6e8e087c22273721bef48eba19640b6d92006c142f5",
        program: "lc0.exe",
        files: &[
            Member {
                name: "lc0.exe",
                bytes: 2_196_992,
                digest: "2130a6b980c8d9543888d3d4b2e45642b550ba73b36e05ae892e9c9130afd5ed",
            },
            Member {
                name: "791556.pb.gz",
                bytes: 18_648_209,
                digest: "b1c7047582a8ad37620849bf328935cb46f2ccbbecb7f2696c30c6b913ed690d",
            },
            Member {
                name: "dnnl.dll",
                bytes: 19_601_280,
                digest: "4c642ebe5e4300fb74417d43cc57d5ef33656f7b5fc536a9655ca02f8120c930",
            },
            Member {
                name: "mimalloc-override.dll",
                bytes: 108_032,
                digest: "e082b62637c82319eb0936e73822a7667c77e263e3d00fb61917e0e3beb677b3",
            },
            Member {
                name: "mimalloc-redirect.dll",
                bytes: 68_096,
                digest: "63dc4f158fd76940ec018b42f83d92d8ceec70043b1ac2a8455fb0d67e1feebf",
            },
        ],
        network: None,
    },
    Package {
        engine: CatalogEngine::Lc0,
        version: "0.32.1",
        variant: EngineVariant::Cuda12,
        os: "windows",
        arch: "x86_64",
        file: "lc0-v0.32.1-windows-gpu-nvidia-cuda12.zip",
        bytes: 581_970_338,
        digest: "8d0ce17676eb15e303bea9e790742d31c94ce5d24107f6187adc58e820f6d2f7",
        program: "lc0.exe",
        files: &[
            Member {
                name: "lc0.exe",
                bytes: 39_470_080,
                digest: "e32164ceb85ab128e6fe5e02d34cf17608d638335ae7d519f82a58c372e9666b",
            },
            Member {
                name: "791556.pb.gz",
                bytes: 18_648_209,
                digest: "b1c7047582a8ad37620849bf328935cb46f2ccbbecb7f2696c30c6b913ed690d",
            },
            Member {
                name: "cublas64_12.dll",
                bytes: 102_518_784,
                digest: "06410281ad6042d2ebd31fa4b315c47acef24dbf9c946f88131e40520c689fbc",
            },
            Member {
                name: "cublasLt64_12.dll",
                bytes: 667_338_752,
                digest: "c78619c3e2be314f5cc84640e88aaf493cf404d921745aab6c5ec057a0a7e0d8",
            },
            Member {
                name: "cudart64_12.dll",
                bytes: 580_608,
                digest: "cf68ac7d47c621988db3343b8a211188e6f94cccf30dec3b15dd52d69fdcf512",
            },
            Member {
                name: "mimalloc-override.dll",
                bytes: 108_032,
                digest: "6f978abab2cf8349e3ed2340c674d6a9b5c99f2880f3748066396adc238f6de6",
            },
            Member {
                name: "mimalloc-redirect.dll",
                bytes: 68_096,
                digest: "63dc4f158fd76940ec018b42f83d92d8ceec70043b1ac2a8455fb0d67e1feebf",
            },
        ],
        network: None,
    },
    // The project's last release with a macOS build. It comes without a network.
    Package {
        engine: CatalogEngine::Lc0,
        version: "0.32.0",
        variant: EngineVariant::Metal,
        os: "macos",
        arch: "universal",
        file: "lc0-v0.32.0-macos_12.6.1",
        bytes: 5_042_416,
        digest: "2d276ad784fc0a9a00dc6e0a71d0340fb8805acf27a1874c769f3d8e7c60c81e",
        program: "lc0-v0.32.0-macos_12.6.1",
        files: &[
            Member {
                name: "lc0-v0.32.0-macos_12.6.1",
                bytes: 5_042_416,
                digest: "2d276ad784fc0a9a00dc6e0a71d0340fb8805acf27a1874c769f3d8e7c60c81e",
            },
            Member {
                name: "791556.pb.gz",
                bytes: 18_648_209,
                digest: "b1c7047582a8ad37620849bf328935cb46f2ccbbecb7f2696c30c6b913ed690d",
            },
        ],
        network: Some(NetworkArchive {
            file: "lc0-v0.32.0-windows-cpu-dnnl.zip",
            bytes: 24_001_721,
            digest: "3e0d20b65db3b5e329aac987ee4cf4a7fffe37acb9895a97c95b5d3b6ce659f4",
        }),
    },
    Package::standalone(
        CatalogEngine::Reckless,
        "0.9.0",
        "linux",
        "x86_64",
        &Member {
            name: "reckless-linux-generic",
            bytes: 64_964_984,
            digest: "a165c726227593a0364e4d52d9a5a635f1b6e2481d559f043b4563957fda8685",
        },
    ),
    Package::standalone(
        CatalogEngine::Reckless,
        "0.9.0",
        "macos",
        "aarch64",
        &Member {
            name: "reckless-macos",
            bytes: 65_329_264,
            digest: "b50eeea3519e7da0e583a255d9d9f86096c513384818e7f01b983c14026a6a0b",
        },
    ),
    Package::standalone(
        CatalogEngine::Reckless,
        "0.9.0",
        "windows",
        "x86_64",
        &Member {
            name: "reckless-windows-generic.exe",
            bytes: 64_625_664,
            digest: "26f4eb1382fb1b3fff5fa599545ec38a9e6375bf48df3f3038b7cb5a7e685c34",
        },
    ),
    Package::standalone(
        CatalogEngine::PlentyChess,
        "8.0.0",
        "linux",
        "x86_64",
        &Member {
            name: "PlentyChess-8.0.0-linux-generic",
            bytes: 53_545_768,
            digest: "60e552dfc6274f5bbf1ada171f721ec5e7c08019a031844c542d4e12c91f6f64",
        },
    ),
    Package::standalone(
        CatalogEngine::PlentyChess,
        "8.0.0",
        "linux",
        "aarch64",
        &Member {
            name: "PlentyChess-8.0.0-linux-neon",
            bytes: 53_519_432,
            digest: "8d996c32ea3252c0cb46e336b7a1d9cd0ce5a8888ed6f91a027bda66e271e814",
        },
    ),
    Package::standalone(
        CatalogEngine::PlentyChess,
        "8.0.0",
        "macos",
        "aarch64",
        &Member {
            name: "PlentyChess-8.0.0-macos-neon",
            bytes: 53_909_160,
            digest: "50c626206b8cff74c11c830bf583560abb96f9ea6b3f0a3c490f98dc46770b21",
        },
    ),
    Package::standalone(
        CatalogEngine::PlentyChess,
        "8.0.0",
        "windows",
        "x86_64",
        &Member {
            name: "PlentyChess-8.0.0-windows-generic.exe",
            bytes: 55_205_376,
            digest: "a29fb8be1edb4bc961290bda03d06acc38a4ed35c2cf9ab235c7c8db0da38ad6",
        },
    ),
    Package::standalone(
        CatalogEngine::Pawnocchio,
        "2.0.1",
        "linux",
        "aarch64",
        &Member {
            name: "pawnocchio-2.0.1-linux-aarch64",
            bytes: 70_081_928,
            digest: "42861edbb8d959b62326d011a8da907fcb752afb1ff089ab33569a52d288c835",
        },
    ),
    Package::standalone(
        CatalogEngine::Pawnocchio,
        "2.0.1",
        "linux",
        "x86_64",
        &Member {
            name: "pawnocchio-2.0.1-linux-x86_64",
            bytes: 70_204_336,
            digest: "b9d7ad6bfd19603c1673765c427a7312a9d93554eb941b09183645a3f7028f77",
        },
    ),
    Package::standalone(
        CatalogEngine::Pawnocchio,
        "2.0.1",
        "macos",
        "aarch64",
        &Member {
            name: "pawnocchio-2.0.1-macos-aarch64-apple_m1",
            bytes: 70_109_848,
            digest: "712e3c97af34cd0aecf57bdad31c88310391fb5421eb496d0004ec7239e4d865",
        },
    ),
    Package::standalone(
        CatalogEngine::Pawnocchio,
        "2.0.1",
        "macos",
        "x86_64",
        &Member {
            name: "pawnocchio-2.0.1-macos-x86_64",
            bytes: 70_023_331,
            digest: "9d64aa5102f5c46239582beb6ce33f507c2311b59e85f4889658bb64e71b4bb3",
        },
    ),
    Package::standalone(
        CatalogEngine::Pawnocchio,
        "2.0.1",
        "windows",
        "aarch64",
        &Member {
            name: "pawnocchio-2.0.1-windows-aarch64.exe",
            bytes: 70_228_992,
            digest: "4788313fe073ed8e725c0e37613fe099106984e1dfe5f3f82fff31898131c37c",
        },
    ),
    Package::standalone(
        CatalogEngine::Pawnocchio,
        "2.0.1",
        "windows",
        "x86_64",
        &Member {
            name: "pawnocchio-2.0.1-windows-x86_64.exe",
            bytes: 70_419_456,
            digest: "9dd8180d92b0084edb7ff889d3669deef3e617be6824a739f852bc0a822636b6",
        },
    ),
    Package::standalone(
        CatalogEngine::Coda,
        "0.9.5",
        "linux",
        "x86_64-v3",
        &Member {
            name: "coda-0.9.5-linux-x86-64-v3",
            bytes: 98_475_488,
            digest: "2c5c5b257001fdde1381d6c4c18ebb78c7554eeb0468806c30c3c11c4e2f0230",
        },
    ),
    Package::standalone(
        CatalogEngine::Coda,
        "0.9.5",
        "macos",
        "aarch64",
        &Member {
            name: "coda-0.9.5-macos-aarch64",
            bytes: 98_571_808,
            digest: "e17d0383c426d65d7a7e022ce27f29b69460e0a81de1b537848ccd6035cec7c8",
        },
    ),
    Package::standalone(
        CatalogEngine::Coda,
        "0.9.5",
        "windows",
        "x86_64-v3",
        &Member {
            name: "coda-0.9.5-windows-x86-64-v3.exe",
            bytes: 98_266_112,
            digest: "cb296cdc0d301b537223f8cc789a2f2aa6c788215c7047ace78ec5d7599c92db",
        },
    ),
    Package::standalone(
        CatalogEngine::Hobbes,
        "4.0",
        "linux",
        "x86_64-v3",
        &Member {
            name: "hobbes-linux-avx2",
            bytes: 91_996_560,
            digest: "d558de76f1487863d21528d84a1fed8fe4462b44da726bda90415cd46ee8cdde",
        },
    ),
    Package::standalone(
        CatalogEngine::Hobbes,
        "4.0",
        "macos",
        "aarch64",
        &Member {
            name: "hobbes-macos",
            bytes: 92_628_528,
            digest: "cc618f86b8dbe49b65a84232315cea6b9bf13d153f1454c6a1518b68895f6202",
        },
    ),
    Package::standalone(
        CatalogEngine::Hobbes,
        "4.0",
        "windows",
        "x86_64-v3",
        &Member {
            name: "hobbes-windows-avx2.exe",
            bytes: 91_698_176,
            digest: "13941be9296a9040a83182c8f31edb6490105554e0086bba822ce7966255934c",
        },
    ),
    Package::standalone(
        CatalogEngine::Viridithas,
        "20.0.0",
        "linux",
        "x86_64-v3",
        &Member {
            name: "viridithas-20-linux-x86-64-v3",
            bytes: 57_800_608,
            digest: "eb53de2fde546f3ba294407e3e8986dc3859bb1818f2ef4cf2fd85d077779973",
        },
    ),
    Package::standalone(
        CatalogEngine::Viridithas,
        "20.0.0",
        "macos",
        "aarch64",
        &Member {
            name: "viridithas-20-macos-aarch64",
            bytes: 56_911_872,
            digest: "9ab84379f0241d94f926666eef8385ab032c585bb3055f27a3fbae423b75fd41",
        },
    ),
    Package::standalone(
        CatalogEngine::Viridithas,
        "20.0.0",
        "windows",
        "x86_64-v3",
        &Member {
            name: "viridithas-20-win-x86-64-v3.exe",
            bytes: 56_549_376,
            digest: "c7fa86b2b46fe1c34b0ea3715ad3b4a61d3d984ec63d50b1d6b4f187332fbc51",
        },
    ),
    Package::standalone(
        CatalogEngine::Crownd,
        "1.0",
        "linux",
        "x86_64-v3",
        &Member {
            name: "crownd_1.0_v3_linux",
            bytes: 59_754_440,
            digest: "bea29cb969bc115d9f4c10086d273180a8da8892538ee76a387761703fd1e38b",
        },
    ),
    Package::standalone(
        CatalogEngine::Crownd,
        "1.0",
        "windows",
        "x86_64-v3",
        &Member {
            name: "crownd_1.0_v3.exe",
            bytes: 59_923_968,
            digest: "27d568828c5ecaec45cd8e7d48b238a9ffac04d4d13fdf92eca5cedfa650e7fe",
        },
    ),
    Package::standalone(
        CatalogEngine::Cinder,
        "0.6.1",
        "linux",
        "x86_64-v3",
        &Member {
            name: "cinder-v0.6.1-linux-avx2",
            bytes: 92_700_344,
            digest: "16b7c6ca425a64027d036e3109e9e3d2f93bfe1568e95b523fd3d1fd3e602869",
        },
    ),
    Package::standalone(
        CatalogEngine::Cinder,
        "0.6.1",
        "macos",
        "aarch64",
        &Member {
            name: "cinder-v0.6.1-mac-neon",
            bytes: 93_217_744,
            digest: "42ce05c1fffda14d116824beb28d4a2d0092a09678b86f6ea708b8fae98934d7",
        },
    ),
    Package::standalone(
        CatalogEngine::Cinder,
        "0.6.1",
        "windows",
        "x86_64-v3",
        &Member {
            name: "cinder-v0.6.1-windows-avx2.exe",
            bytes: 92_520_448,
            digest: "d6d152f44bdfd4b5b5f114cf4733b57cca5e6f341a98b3fa5dbd46dfcea1eb82",
        },
    ),
    Package::standalone(
        CatalogEngine::Stormphrax,
        "8.0.0",
        "linux",
        "x86_64-v3",
        &Member {
            name: "stormphrax-8.0.0-avx2-bmi2",
            bytes: 56_785_872,
            digest: "01aa7cfa6135a5ddd24ad80a85945b0b1c310d7f1f3fb41e3bea4951f38ef8f7",
        },
    ),
    Package::standalone(
        CatalogEngine::Stormphrax,
        "8.0.0",
        "macos",
        "aarch64",
        &Member {
            name: "stormphrax-8.0.0-apple-m1",
            bytes: 57_057_112,
            digest: "5e6078f102af5bdd69e1b38ae7843581717fb42f2d0fe8d75f20ef8d097b3207",
        },
    ),
    Package::standalone(
        CatalogEngine::Stormphrax,
        "8.0.0",
        "windows",
        "x86_64-v3",
        &Member {
            name: "stormphrax-8.0.0-avx2-bmi2.exe",
            bytes: 57_000_448,
            digest: "baf96b2a32c338f0bd3daa89f2fb6e7f6d0584e11843e52101d4b83128f8523c",
        },
    ),
    Package::standalone(
        CatalogEngine::Berserk,
        "14",
        "windows",
        "x86_64-v3",
        &Member {
            name: "berserk-14-avx2.exe",
            bytes: 26_567_470,
            digest: "129df854a536d72143d431d1b764ddbd7e50e2f54c28e6ac9ffb50d7a85d6462",
        },
    ),
];

/// The x86-64-v3 builds need every v2 and v3 CPU feature and an operating system that saves the
/// AVX registers, which the detection of `xsave`, `avx`, `avx2` and `fma` includes. The Linux
/// builds also need glibc.
#[cfg(all(
    target_arch = "x86_64",
    any(target_os = "windows", all(target_os = "linux", target_env = "gnu"))
))]
fn x86_64_v3() -> bool {
    use std::arch::{is_x86_feature_detected, x86_64::__cpuid};

    is_x86_feature_detected!("cmpxchg16b")
        && is_x86_feature_detected!("popcnt")
        && is_x86_feature_detected!("sse3")
        && is_x86_feature_detected!("ssse3")
        && is_x86_feature_detected!("sse4.1")
        && is_x86_feature_detected!("sse4.2")
        && is_x86_feature_detected!("xsave")
        && is_x86_feature_detected!("avx")
        && is_x86_feature_detected!("avx2")
        && is_x86_feature_detected!("bmi1")
        && is_x86_feature_detected!("bmi2")
        && is_x86_feature_detected!("f16c")
        && is_x86_feature_detected!("fma")
        && is_x86_feature_detected!("lzcnt")
        && is_x86_feature_detected!("movbe")
        // The macro has no name for LAHF and SAHF. Every x86-64 CPU has this CPUID leaf.
        && __cpuid(0x8000_0001).ecx & 1 == 1
}

#[cfg(not(all(
    target_arch = "x86_64",
    any(target_os = "windows", all(target_os = "linux", target_env = "gnu"))
)))]
fn x86_64_v3() -> bool {
    false
}

impl CatalogEngine {
    fn project(self) -> (&'static str, &'static str, &'static str) {
        match self {
            Self::Stockfish => ("Stockfish", "official-stockfish/Stockfish", "sf_"),
            Self::Lc0 => ("Leela Chess Zero", "LeelaChessZero/lc0", "v"),
            Self::Reckless => ("Reckless", "codedeliveryservice/Reckless", "v"),
            Self::PlentyChess => ("PlentyChess", "Yoshie2000/PlentyChess", "b-v"),
            Self::Pawnocchio => ("pawnocchio", "JonathanHallstrom/pawnocchio", "v"),
            Self::Coda => ("Coda", "adamtwiss/coda", "v"),
            Self::Hobbes => ("Hobbes", "kelseyde/hobbes-chess-engine", ""),
            Self::Viridithas => ("Viridithas", "cosmobobak/viridithas", "v"),
            Self::Crownd => ("Crownd", "thomashuijbregts/Crownd", "v"),
            Self::Cinder => ("Cinder", "brunocodutra/cinder", "v"),
            Self::Stormphrax => ("Stormphrax", "Ciekce/Stormphrax", "v"),
            Self::Berserk => ("Berserk", "jhonnold/berserk", ""),
        }
    }

    fn version(self) -> &'static str {
        self.version_on(std::env::consts::OS)
    }

    fn version_on(self, os: &str) -> &'static str {
        match self {
            Self::Stockfish => "19",
            Self::Lc0 if os == "macos" => "0.32.0",
            Self::Lc0 => "0.32.1",
            Self::Reckless => "0.9.0",
            Self::PlentyChess | Self::Stormphrax => "8.0.0",
            Self::Pawnocchio => "2.0.1",
            Self::Coda => "0.9.5",
            Self::Hobbes => "4.0",
            Self::Viridithas => "20.0.0",
            Self::Crownd => "1.0",
            Self::Cinder => "0.6.1",
            Self::Berserk => "14",
        }
    }

    fn source(self, operation: &str, version: &str) -> String {
        let (_, repository, prefix) = self.project();
        format!("https://github.com/{repository}/releases/{operation}/{prefix}{version}")
    }

    fn compatible(self) -> impl Iterator<Item = &'static Package> {
        PACKAGES.iter().filter(move |package| {
            package.engine == self && package.version == self.version() && package.supported()
        })
    }

    fn check(self) -> Result<String, &'static str> {
        let (_, repository, _) = self.project();
        let url = format!("https://api.github.com/repos/{repository}/releases/latest");
        let body = request(&url, false).map_err(|_| NETWORK)?;
        self.read_version(body.take(512 * 1024))
    }

    fn read_version(self, input: impl Read) -> Result<String, &'static str> {
        #[derive(Deserialize)]
        struct Release {
            tag_name: String,
            draft: bool,
            prerelease: bool,
        }
        let release: Release = serde_json::from_reader(input).map_err(|_| NETWORK)?;
        let version = release
            .tag_name
            .strip_prefix(self.project().2)
            .ok_or(NETWORK)?;
        if release.draft
            || release.prerelease
            || version.len() > 24
            || !version.split('.').all(|number| {
                !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
            })
        {
            return Err(NETWORK);
        }
        Ok(version.into())
    }
}

pub(super) fn check_updates() -> super::Response {
    let releases = PROJECTS
        .into_iter()
        .filter(|engine| engine.compatible().next().is_some())
        .map(|engine| ReleaseCheck {
            engine,
            latest: engine.check(),
        })
        .collect();
    super::Response::CheckEngineUpdates { releases }
}

fn package_at(path: &Path) -> Option<&'static Package> {
    let folder = path.parent()?;
    if !folder.parent()?.ends_with("engines/releases") {
        return None;
    }
    PACKAGES.iter().find(|package| {
        folder.file_name() == Some(package.folder().as_ref())
            && path.file_name() == Some(package.program.as_ref())
    })
}

pub(super) fn network(path: &Path) -> Option<String> {
    let package = package_at(path)?;
    let network = package
        .files
        .iter()
        .find(|file| file.name.ends_with(".pb.gz"))?;
    Some(network.path(path.parent()?).to_str()?.to_owned())
}

pub(super) fn managed(directory: &Path, path: &Path) -> Option<CatalogEngine> {
    let package = package_at(path)?;
    let root = directory.canonicalize().ok()?.join("engines/releases");
    (path == root.join(package.folder()).join(package.program)).then_some(package.engine)
}

pub(super) fn offers(directory: &Path, entries: &[EngineEntry]) -> Vec<EngineOffer> {
    let os = match std::env::consts::OS {
        "macos" => "macOS",
        "windows" => "Windows",
        "linux" => "Linux",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "ARM64",
        "x86_64" => "x64",
        other => other,
    };
    PROJECTS
        .into_iter()
        .map(|engine| {
            let installed = entries.iter().find_map(|entry| {
                let path = &entry.path;
                if managed(directory, path) != Some(engine) || !path.is_file() {
                    return None;
                }
                let package = package_at(path)?;
                Some(InstalledRelease {
                    path: path.clone(),
                    version: package.version,
                    variant: package.variant,
                    update: package.version != engine.version()
                        && engine
                            .compatible()
                            .any(|build| build.variant == package.variant),
                })
            });
            EngineOffer {
                engine,
                name: engine.project().0,
                version: engine.version(),
                platform: format!("{os} {arch}"),
                source: engine.source("tag", engine.version()),
                builds: engine
                    .compatible()
                    .map(|package| EngineBuild {
                        variant: package.variant,
                        bytes: package.download_bytes(),
                    })
                    .collect(),
                installed,
            }
        })
        .collect()
}

static INSTALL: Mutex<()> = Mutex::new(());
static RECEIVED: AtomicU32 = AtomicU32::new(0);

pub(super) fn poll_download() -> super::Response {
    super::Response::PollEngineDownload {
        received: RECEIVED.load(Ordering::Relaxed),
    }
}

fn asset_url(location: &str) -> io::Result<Url> {
    Url::parse(location)
        .ok()
        .filter(|url| {
            url.scheme() == "https"
                && url.host_str() == Some("release-assets.githubusercontent.com")
                && url.port().is_none()
                && url.username().is_empty()
                && url.password().is_none()
        })
        .ok_or_else(|| io::Error::other("GitHub redirected to an unexpected download site."))
}

fn request(address: &str, asset: bool) -> io::Result<impl Read + use<>> {
    let agent = ureq::Agent::config_builder()
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .max_redirects(0)
        .http_status_as_error(false)
        .timeout_per_read(Some(Duration::from_secs(30)))
        .timeout_per_write(Some(Duration::from_secs(30)))
        .timeout_resolve(Some(Duration::from_secs(15)))
        .timeout_recv_response(Some(Duration::from_secs(30)))
        .timeout_connect(Some(Duration::from_secs(10)))
        .build()
        .new_agent();
    let get = |url: &str| {
        agent
            .get(url)
            .header("User-Agent", "zobrist-desktop")
            .call()
            .map_err(|_| io::Error::other(NETWORK))
    };
    let mut response = get(address)?;
    if asset && response.status().as_u16() == 302 {
        let location = response
            .headers()
            .get("location")
            .and_then(|value| value.to_str().ok())
            .ok_or_else(|| io::Error::other(NETWORK))?;
        response = get(asset_url(location)?.as_str())?;
    }
    if response.status().as_u16() != 200 {
        return Err(io::Error::other(NETWORK));
    }
    Ok(response.into_body().into_reader())
}

/// Copies a file that must match its pinned size and SHA-256, and counts it for a running task.
pub(super) fn verified_copy(
    mut input: impl Read,
    mut output: impl Write,
    bytes: u32,
    expected: &str,
    progress: Option<(&PendingWrite, &AtomicU32)>,
) -> io::Result<()> {
    let mut digest = Sha256::new();
    let mut total = 0u32;
    let mut buffer = [0; 16 * 1024];
    loop {
        if let Some((task, _)) = progress {
            task.check()?;
        }
        let limit = buffer.len().min((bytes - total) as usize + 1);
        let count = input.read(&mut buffer[..limit])?;
        if count == 0 {
            break;
        }
        let count_bytes = u32::try_from(count).map_err(io::Error::other)?;
        total += count_bytes;
        if total > bytes {
            return Err(io::Error::other(CORRUPT));
        }
        digest.update(&buffer[..count]);
        output.write_all(&buffer[..count])?;
        if let Some((_, received)) = progress {
            received.fetch_add(count_bytes, Ordering::Relaxed);
        }
    }
    if total != bytes || hex::encode(digest.finalize()) != expected {
        return Err(io::Error::other(CORRUPT));
    }
    Ok(())
}

impl Member {
    fn path(&self, directory: &Path) -> PathBuf {
        directory.join(self.name.rsplit('/').next().unwrap_or_default())
    }

    fn extract(&self, directory: &Path, input: impl Read) -> io::Result<()> {
        let mut file = File::create_new(self.path(directory))?;
        verified_copy(input, &mut file, self.bytes, self.digest, None)?;
        file.sync_all()
    }

    fn verify(&self, folder: &Path) -> io::Result<()> {
        let path = self.path(folder);
        if !path.symlink_metadata()?.is_file() || path.canonicalize()? != path {
            return Err(io::Error::other(CORRUPT));
        }
        verified_copy(File::open(path)?, io::sink(), self.bytes, self.digest, None)
    }
}

fn extract_zip(archive: File, members: &[Member], directory: &Path) -> io::Result<()> {
    let mut input = zip::ZipArchive::new(archive)?;
    for member in members {
        let entry = input.by_name(member.name)?;
        if !entry.is_file() || entry.is_symlink() || entry.size() != u64::from(member.bytes) {
            return Err(io::Error::other(CORRUPT));
        }
        member.extract(directory, entry)?;
    }
    Ok(())
}

impl Package {
    const fn standalone(
        engine: CatalogEngine,
        version: &'static str,
        os: &'static str,
        arch: &'static str,
        program: &'static Member,
    ) -> Self {
        Self {
            engine,
            version,
            variant: EngineVariant::Cpu,
            os,
            arch,
            file: program.name,
            bytes: program.bytes,
            digest: program.digest,
            program: program.name,
            files: std::slice::from_ref(program),
            network: None,
        }
    }

    fn supports(&self, os: &str, arch: &str, x86_64_v3: bool) -> bool {
        self.os == os
            && match self.arch {
                "universal" => matches!(arch, "x86_64" | "aarch64"),
                "x86_64-v3" => arch == "x86_64" && x86_64_v3,
                required => required == arch,
            }
    }

    fn supported(&self) -> bool {
        self.supports(std::env::consts::OS, std::env::consts::ARCH, x86_64_v3())
    }

    fn address(&self, file: &str) -> String {
        format!("{}/{file}", self.engine.source("download", self.version))
    }

    fn download_bytes(&self) -> u32 {
        self.bytes + self.network.map_or(0, |network| network.bytes)
    }

    fn folder(&self) -> String {
        format!(
            "{}-{}",
            self.version,
            self.file
                .trim_end_matches(".tar.gz")
                .trim_end_matches(".zip")
        )
    }

    fn verify(&self, folder: &Path) -> io::Result<()> {
        if folder.canonicalize()? != folder || fs::read_dir(folder)?.count() != self.files.len() {
            return Err(io::Error::other(CORRUPT));
        }
        for file in self.files {
            file.verify(folder)?;
        }
        Ok(())
    }

    fn unpack(&self, archive: File, network: Option<File>, directory: &Path) -> io::Result<()> {
        if let [program, rest @ ..] = self.files
            && program.name == self.file
        {
            program.extract(directory, archive)?;
            if let Some(network) = network {
                extract_zip(network, rest, directory)?;
            }
        } else if Path::new(self.file)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"))
        {
            extract_zip(archive, self.files, directory)?;
        } else {
            let mut input = tar::Archive::new(flate2::read::GzDecoder::new(archive));
            let mut matched = 0;
            for entry in input.entries()? {
                let entry = entry?;
                let path = entry.path()?;
                if let Some(member) = self
                    .files
                    .iter()
                    .find(|member| path == Path::new(member.name))
                {
                    if !entry.header().entry_type().is_file()
                        || entry.size() != u64::from(member.bytes)
                    {
                        return Err(io::Error::other(CORRUPT));
                    }
                    member.extract(directory, entry)?;
                    matched += 1;
                }
            }
            if matched != self.files.len() {
                return Err(io::Error::other(CORRUPT));
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            fs::set_permissions(
                directory.join(self.program),
                fs::Permissions::from_mode(0o700),
            )?;
        }
        Ok(())
    }

    fn publish(&self, target: &Path, input: impl Read, task: &PendingWrite) -> io::Result<()> {
        let mut archive = tempfile::tempfile()?;
        verified_copy(
            input,
            &mut archive,
            self.bytes,
            self.digest,
            Some((task, &RECEIVED)),
        )?;
        archive.rewind()?;
        let network = self
            .network
            .map(|network| {
                let mut file = tempfile::tempfile()?;
                let input = request(&self.address(network.file), true)?;
                verified_copy(
                    input,
                    &mut file,
                    network.bytes,
                    network.digest,
                    Some((task, &RECEIVED)),
                )?;
                file.rewind()?;
                io::Result::Ok(file)
            })
            .transpose()?;
        let root = target.parent().ok_or(io::ErrorKind::InvalidInput)?;
        if root.canonicalize()? != root {
            return Err(io::Error::other(CORRUPT));
        }
        // After the second close a blocked network reader may still own the anonymous download.
        task.begin_publication()?;
        let stage = tempfile::tempdir_in(root)?;
        self.unpack(archive, network, stage.path())?;
        if target.try_exists()? || root.canonicalize()? != root {
            return Err(io::Error::other(
                "The release folder changed during the download.",
            ));
        }
        fs::rename(stage.path(), target)
    }

    fn install(&self, directory: &Path, task: &PendingWrite) -> io::Result<Vec<EngineEntry>> {
        task.check()?;
        fs::create_dir_all(directory)?;
        let mut root = directory.canonicalize()?;
        for component in ["engines", "releases"] {
            root.push(component);
            fs::create_dir_all(&root)?;
            if root.canonicalize()? != root {
                return Err(io::Error::other(
                    "The folder for installed engines is a link to another place. Replace it with a normal folder.",
                ));
            }
        }
        let folder = root.join(self.folder());
        let path = folder.join(self.program);
        if folder.try_exists()? {
            self.verify(&folder).map_err(|_| {
                io::Error::other(format!(
                    "A different or incomplete release already exists at {}. Move it aside and retry.",
                    folder.display()
                ))
            })?;
            task.begin_publication()?;
            RECEIVED.store(self.download_bytes(), Ordering::Relaxed);
        } else {
            self.publish(&folder, request(&self.address(self.file), true)?, task)?;
            self.verify(&folder)?;
        }
        let identity = zobrist_engine::test_engine(&path)?;
        engines::register_release(directory, &path, self.engine, identity)
    }
}

impl CatalogEngine {
    pub(super) fn install(
        self,
        variant: EngineVariant,
        directory: &Path,
        task: &PendingWrite,
    ) -> io::Result<Vec<EngineEntry>> {
        let package = self
            .compatible()
            .find(|package| package.variant == variant)
            .ok_or_else(|| io::Error::other(INCOMPATIBLE))?;
        let _install = INSTALL
            .try_lock()
            .map_err(|_| io::Error::other("Another engine installation is in progress."))?;
        RECEIVED.store(0, Ordering::Relaxed);
        let result = package.install(directory, task);
        RECEIVED.store(0, Ordering::Relaxed);
        result.map_err(|error| {
            if error.kind() == io::ErrorKind::Interrupted {
                io::Error::new(io::ErrorKind::Interrupted, "Engine download cancelled.")
            } else {
                error
            }
        })
    }
}

pub(super) fn check_launch(directory: &Path, path: &Path) -> io::Result<()> {
    let Some(parent) = path.parent() else {
        return Ok(());
    };
    if let Some(package) = package_at(path) {
        if !package.supported() {
            return Err(io::Error::other(INCOMPATIBLE));
        }
        return package.verify(parent);
    }
    if path.starts_with(directory.canonicalize()?.join("engines/releases")) {
        return Err(io::Error::other(INCOMPATIBLE));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::{env, process};

    use serde_json::json;

    use super::*;
    use crate::ipc::EngineAction;

    #[test]
    fn only_the_reviewed_projects_are_offered() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let listed = json!(offers(directory.path(), &[]));
        assert_eq!(listed[0]["engine"], "Stockfish");
        assert_eq!(listed[1]["engine"], "Lc0");
        assert_eq!(listed[2]["engine"], "Reckless");
        assert_eq!(listed[2]["name"], "Reckless");
        assert_eq!(listed[2]["version"], "0.9.0");
        assert_eq!(
            listed[2]["source"],
            "https://github.com/codedeliveryservice/Reckless/releases/tag/v0.9.0"
        );
        assert_eq!(listed[3]["engine"], "PlentyChess");
        assert_eq!(listed[3]["name"], "PlentyChess");
        assert_eq!(listed[3]["version"], "8.0.0");
        assert_eq!(
            listed[3]["source"],
            "https://github.com/Yoshie2000/PlentyChess/releases/tag/b-v8.0.0"
        );
        assert_eq!(listed[4]["engine"], "Pawnocchio");
        assert_eq!(listed[4]["name"], "pawnocchio");
        assert_eq!(listed[4]["version"], "2.0.1");
        assert_eq!(
            listed[4]["source"],
            "https://github.com/JonathanHallstrom/pawnocchio/releases/tag/v2.0.1"
        );
        let optimized = [
            (
                "Coda",
                "0.9.5",
                Some(98_475_488),
                "https://github.com/adamtwiss/coda/releases/tag/v0.9.5",
            ),
            (
                "Hobbes",
                "4.0",
                Some(91_996_560),
                "https://github.com/kelseyde/hobbes-chess-engine/releases/tag/4.0",
            ),
            (
                "Viridithas",
                "20.0.0",
                Some(57_800_608),
                "https://github.com/cosmobobak/viridithas/releases/tag/v20.0.0",
            ),
            (
                "Crownd",
                "1.0",
                Some(59_754_440),
                "https://github.com/thomashuijbregts/Crownd/releases/tag/v1.0",
            ),
            (
                "Cinder",
                "0.6.1",
                Some(92_700_344),
                "https://github.com/brunocodutra/cinder/releases/tag/v0.6.1",
            ),
            (
                "Stormphrax",
                "8.0.0",
                Some(56_785_872),
                "https://github.com/Ciekce/Stormphrax/releases/tag/v8.0.0",
            ),
            (
                "Berserk",
                "14",
                None,
                "https://github.com/jhonnold/berserk/releases/tag/14",
            ),
        ];
        assert_eq!(listed.as_array().unwrap().len(), 5 + optimized.len());
        for (index, (engine, version, bytes, source)) in optimized.into_iter().enumerate() {
            let offer = &listed[5 + index];
            assert_eq!(offer["engine"], engine);
            assert_eq!(offer["name"], engine);
            assert_eq!(offer["version"], version);
            assert_eq!(offer["source"], source);
            if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
                let builds = match bytes {
                    Some(bytes) if x86_64_v3() => json!([{"variant":"Cpu", "bytes":bytes}]),
                    _ => json!([]),
                };
                assert_eq!(offer["builds"], builds);
            }
        }
        if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
            assert_eq!(
                listed[2]["builds"],
                json!([{"variant":"Cpu", "bytes":64_964_984}])
            );
            assert_eq!(
                listed[3]["builds"],
                json!([{"variant":"Cpu", "bytes":53_545_768}])
            );
            assert_eq!(
                listed[4]["builds"],
                json!([{"variant":"Cpu", "bytes":70_204_336}])
            );
        }
        Ok(())
    }

    #[test]
    fn managed_lc0_uses_the_bundled_network_from_any_working_directory() {
        for package in PACKAGES {
            let folder = Path::new("a profile/engines/releases").join(package.folder());
            let program = folder.join(package.program);
            let expected = match package.engine {
                CatalogEngine::Stockfish
                | CatalogEngine::Reckless
                | CatalogEngine::PlentyChess
                | CatalogEngine::Pawnocchio
                | CatalogEngine::Coda
                | CatalogEngine::Hobbes
                | CatalogEngine::Viridithas
                | CatalogEngine::Crownd
                | CatalogEngine::Cinder
                | CatalogEngine::Stormphrax
                | CatalogEngine::Berserk => None,
                CatalogEngine::Lc0 => {
                    Some(folder.join("791556.pb.gz").to_str().unwrap().to_owned())
                }
            };
            assert_eq!(network(&program), expected);
        }
        assert_eq!(network(Path::new("personal/lc0.exe")), None);
    }

    // Only these tests exercise the process-wide installation slot.
    static INSTALL_TEST: Mutex<()> = Mutex::new(());

    #[test]
    fn polling_never_takes_the_installation_slot() {
        let _serial = INSTALL_TEST.lock().unwrap();
        let start = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                start.wait();
                for _ in 0..50_000 {
                    std::hint::black_box(poll_download());
                }
            });
            start.wait();
            for _ in 0..50_000 {
                assert!(INSTALL.try_lock().is_ok());
            }
        });
    }

    #[test]
    fn cancellation_only_revokes_the_active_installation() -> io::Result<()> {
        let games = crate::ipc::SharedGames::default();
        let request = serde_json::from_value(json!({
            "type":"EngineInventory", "action":{"type":"Download", "engine":"Lc0","variant":"Dnnl"}
        }))?;
        assert!(!games.cancel_engine_download());
        let running = games.start_write(&request)?.unwrap();
        assert!(games.start_write(&request).is_err());
        assert!(games.cancel_engine_download());
        assert_eq!(
            running.permission().begin_publication().unwrap_err().kind(),
            io::ErrorKind::Interrupted
        );
        drop(running);
        let retry = games.start_write(&request)?.unwrap();
        retry.permission().begin_publication()?;
        assert!(!games.cancel_engine_download());
        Ok(())
    }

    #[test]
    fn a_replacement_keeps_the_default_and_cannot_duplicate_a_registered_path() -> io::Result<()> {
        let work = tempfile::tempdir()?;
        let root = work.path().canonicalize()?;
        let base = root.join("engines/releases");
        let programs: Vec<_> = PACKAGES
            .iter()
            .filter(|package| package.engine == CatalogEngine::Lc0)
            .map(|package| base.join(package.folder()).join(package.program))
            .collect();
        let first = &programs[0];
        let second = &programs[1];
        let manual = root.join("other/lc0.exe");
        let inventory = root.join("engines.json");
        let identity = || zobrist_engine::Identity {
            name: Some("Lc0".into()),
            author: None,
        };
        fs::write(&inventory, serde_json::to_vec(&[first, &manual, second])?)?;
        engines::register_release(&root, second, CatalogEngine::Lc0, identity())?;
        let updated: Vec<PathBuf> = serde_json::from_slice(&fs::read(&inventory)?)?;
        assert_eq!(updated, [second.clone(), manual.clone()]);
        engines::register_release(&root, second, CatalogEngine::Lc0, identity())?;
        assert_eq!(EngineAction::List.apply(&root)?.len(), 2);

        fs::write(&inventory, serde_json::to_vec(&[&manual, first])?)?;
        EngineAction::SetDefault {
            path: first.clone(),
        }
        .apply(&root)?;
        engines::register_release(&root, second, CatalogEngine::Lc0, identity())?;
        let entries = EngineAction::List.apply(&root)?;
        assert_eq!(entries[0].path, manual);
        assert_eq!(&entries[1].path, second);
        assert_eq!(serde_json::to_value(entries)?[1]["is_default"], true);
        Ok(())
    }

    #[test]
    fn a_failed_inventory_write_leaves_the_previous_default_intact() -> io::Result<()> {
        let work = tempfile::tempdir()?;
        let root = work.path().canonicalize()?;
        let package = &PACKAGES[0];
        let program = root
            .join("engines/releases")
            .join(package.folder())
            .join(package.program);
        let inventory = root.join("engines.json");
        let original = serde_json::to_vec(&[root.join("own.exe")])?;
        fs::write(&inventory, &original)?;
        fs::create_dir(root.join("engines.tmp"))?;
        let identity = zobrist_engine::Identity {
            name: None,
            author: None,
        };
        assert!(engines::register_release(&root, &program, package.engine, identity).is_err());
        assert_eq!(fs::read(&inventory)?, original);
        Ok(())
    }

    #[test]
    fn closing_twice_revokes_an_engine_download_without_blocking_lichess() -> io::Result<()> {
        let games = crate::ipc::SharedGames::default();
        let request = serde_json::from_value(json!({
            "type":"EngineInventory", "action":{"type":"Download", "engine":"Stockfish","variant":"Universal"}
        }))?;
        let running = games.start_write(&request)?.unwrap();
        let disconnect =
            serde_json::from_value(json!({"type":"LichessAccount","action":"Disconnect"}))?;
        assert!(games.start_write(&disconnect)?.is_none());
        assert_eq!(
            json!(games.prepare_to_close(false))["message"],
            "A download is still running. Zobrist closes when it finishes. Close again to stop it and quit."
        );
        assert_eq!(json!(games.prepare_to_close(true))["message"], json!(null));
        assert_eq!(
            running.permission().begin_publication().unwrap_err().kind(),
            io::ErrorKind::Interrupted
        );
        assert!(games.start_write(&request).is_err());
        Ok(())
    }

    #[test]
    fn copied_registrations_cannot_bypass_the_catalog_checks() -> io::Result<()> {
        let work = env::temp_dir().join(format!("zobrist-engine-moved-{}", process::id()));
        let folder = work.join("old").join("engines").join("releases");
        fs::create_dir_all(&folder)?;
        let profile = work.join("new");
        fs::create_dir(&profile)?;
        let package = &PACKAGES[0];
        let folder = folder.canonicalize()?.join(package.folder());
        fs::create_dir(&folder)?;
        let path = folder.join(package.program);
        fs::write(&path, "changed")?;
        fs::write(profile.join("engines.json"), serde_json::to_vec(&[&path])?)?;
        assert!(engines::program_to_start(&profile, None).is_err());
        fs::remove_dir_all(work)
    }

    #[test]
    fn only_a_supported_build_can_be_selected() {
        let files = |os, arch| {
            PACKAGES
                .iter()
                .filter(|package| package.supports(os, arch, false))
                .map(|package| package.file)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            files("windows", "x86_64"),
            [
                "stockfish-windows-x86-64-universal.zip",
                "lc0-v0.32.1-windows-cpu-dnnl.zip",
                "lc0-v0.32.1-windows-gpu-nvidia-cuda12.zip",
                "reckless-windows-generic.exe",
                "PlentyChess-8.0.0-windows-generic.exe",
                "pawnocchio-2.0.1-windows-x86_64.exe",
            ]
        );
        assert_eq!(
            files("windows", "aarch64"),
            [
                "stockfish-windows-arm64-universal.zip",
                "pawnocchio-2.0.1-windows-aarch64.exe"
            ]
        );
        assert_eq!(
            files("macos", "x86_64"),
            [
                "stockfish-macos-universal.tar.gz",
                "lc0-v0.32.0-macos_12.6.1",
                "pawnocchio-2.0.1-macos-x86_64"
            ]
        );
        assert_eq!(
            files("macos", "aarch64"),
            [
                "stockfish-macos-universal.tar.gz",
                "lc0-v0.32.0-macos_12.6.1",
                "reckless-macos",
                "PlentyChess-8.0.0-macos-neon",
                "pawnocchio-2.0.1-macos-aarch64-apple_m1",
                "coda-0.9.5-macos-aarch64",
                "hobbes-macos",
                "viridithas-20-macos-aarch64",
                "cinder-v0.6.1-mac-neon",
                "stormphrax-8.0.0-apple-m1",
            ]
        );
        assert_eq!(
            files("linux", "x86_64"),
            [
                "stockfish-linux-x86-64-universal.tar.gz",
                "reckless-linux-generic",
                "PlentyChess-8.0.0-linux-generic",
                "pawnocchio-2.0.1-linux-x86_64",
            ]
        );
        assert_eq!(
            files("linux", "aarch64"),
            [
                "stockfish-linux-arm64-universal.tar.gz",
                "PlentyChess-8.0.0-linux-neon",
                "pawnocchio-2.0.1-linux-aarch64",
            ]
        );
        assert_eq!(files("linux", "x86"), [] as [&str; 0]);
        assert_eq!(files("macos", "powerpc"), [] as [&str; 0]);
        for package in PACKAGES {
            assert!(
                package
                    .files
                    .iter()
                    .any(|member| member.path(Path::new("")) == Path::new(package.program))
            );
            if package.engine == CatalogEngine::Lc0 {
                assert!(
                    package
                        .files
                        .iter()
                        .any(|member| member.name == "791556.pb.gz")
                );
                assert!(package.files.iter().all(|member| {
                    !Path::new(member.name)
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd"))
                        && !member.name.contains("training")
                }));
            }
        }
    }

    #[test]
    fn cpu_features_only_add_the_optimized_x86_64_builds() {
        let files = |os, arch, x86_64_v3| {
            PACKAGES
                .iter()
                .filter(|package| package.supports(os, arch, x86_64_v3))
                .map(|package| package.file)
                .collect::<Vec<_>>()
        };
        for (os, arch) in [
            ("windows", "aarch64"),
            ("macos", "x86_64"),
            ("macos", "aarch64"),
            ("linux", "aarch64"),
            ("linux", "x86"),
        ] {
            assert_eq!(files(os, arch, true), files(os, arch, false));
        }
        let mut expected = files("linux", "x86_64", false);
        expected.extend([
            "coda-0.9.5-linux-x86-64-v3",
            "hobbes-linux-avx2",
            "viridithas-20-linux-x86-64-v3",
            "crownd_1.0_v3_linux",
            "cinder-v0.6.1-linux-avx2",
            "stormphrax-8.0.0-avx2-bmi2",
        ]);
        assert_eq!(files("linux", "x86_64", true), expected);
        let mut expected = files("windows", "x86_64", false);
        expected.extend([
            "coda-0.9.5-windows-x86-64-v3.exe",
            "hobbes-windows-avx2.exe",
            "viridithas-20-win-x86-64-v3.exe",
            "crownd_1.0_v3.exe",
            "cinder-v0.6.1-windows-avx2.exe",
            "stormphrax-8.0.0-avx2-bmi2.exe",
            "berserk-14-avx2.exe",
        ]);
        assert_eq!(files("windows", "x86_64", true), expected);
    }

    /// A new engine needs a build for all three systems, or the maintainer's yes to a new gap here.
    #[test]
    fn every_engine_is_offered_on_windows_mac_and_linux_except_the_known_gaps() {
        let mut gaps = Vec::new();
        for engine in PROJECTS {
            for (os, arch) in [
                ("windows", "x86_64"),
                ("macos", "aarch64"),
                ("linux", "x86_64"),
            ] {
                if !PACKAGES.iter().any(|package| {
                    package.engine == engine
                        && package.version == engine.version_on(os)
                        && package.supports(os, arch, true)
                }) {
                    gaps.push((engine.project().0, os));
                }
            }
        }
        assert_eq!(
            gaps,
            [
                // The project publishes no build for this system.
                ("Leela Chess Zero", "linux"),
                // The code only supports x86 processors with AVX2.
                ("Crownd", "macos"),
                // The project only publishes builds for Windows.
                ("Berserk", "macos"),
                ("Berserk", "linux"),
            ]
        );
    }

    /// Run by name on each system: the download is large and needs the network.
    #[test]
    #[ignore = "downloads every engine offered on this computer"]
    fn every_offered_engine_installs_and_answers() -> io::Result<()> {
        let _serial = INSTALL_TEST.lock().unwrap();
        let directory = tempfile::tempdir()?;
        let root = directory.path().canonicalize()?;
        let offered: Vec<_> = PROJECTS
            .into_iter()
            .filter(|engine| engine.compatible().next().is_some())
            .collect();
        for engine in &offered {
            // The CUDA build needs an NVIDIA graphics card.
            for package in engine
                .compatible()
                .filter(|package| package.variant != EngineVariant::Cuda12)
            {
                engine
                    .install(package.variant, &root, &PendingWrite::default())
                    .map_err(|error| io::Error::other(format!("{}: {error}", package.file)))?;
            }
        }
        let entries = EngineAction::List.apply(&root)?;
        let installed: Vec<_> = entries
            .iter()
            .filter_map(|entry| managed(&root, &entry.path))
            .collect();
        assert_eq!(installed, offered);
        for entry in entries {
            check_launch(&root, &entry.path)?;
        }
        Ok(())
    }

    #[cfg(all(target_os = "linux", target_env = "gnu", target_arch = "x86_64"))]
    #[test]
    fn optimized_builds_need_every_cpu_feature_the_kernel_reports() -> io::Result<()> {
        let report = fs::read_to_string("/proc/cpuinfo")?;
        let flags: Vec<_> = report
            .lines()
            .find(|line| line.starts_with("flags"))
            .unwrap()
            .split_whitespace()
            .collect();
        let required = [
            "cx16", "lahf_lm", "popcnt", "movbe", "ssse3", "sse4_1", "sse4_2", "xsave", "avx",
            "avx2", "bmi1", "bmi2", "f16c", "fma", "abm", "pni",
        ];
        let complete = required.iter().all(|flag| flags.contains(flag));
        assert_eq!(x86_64_v3(), complete);
        Ok(())
    }

    #[test]
    fn optimized_builds_use_their_official_download_and_reject_changed_files() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let work = directory.path().canonicalize()?;
        let releases = work.join("engines/releases");
        fs::create_dir_all(&releases)?;
        let packages: Vec<_> = PACKAGES
            .iter()
            .filter(|package| {
                PACKAGES.iter().any(|optimized| {
                    optimized.engine == package.engine && optimized.arch == "x86_64-v3"
                })
            })
            .collect();
        let addresses: Vec<_> = packages
            .iter()
            .map(|package| package.address(package.file))
            .collect();
        assert_eq!(
            addresses,
            [
                "https://github.com/adamtwiss/coda/releases/download/v0.9.5/coda-0.9.5-linux-x86-64-v3",
                "https://github.com/adamtwiss/coda/releases/download/v0.9.5/coda-0.9.5-macos-aarch64",
                "https://github.com/adamtwiss/coda/releases/download/v0.9.5/coda-0.9.5-windows-x86-64-v3.exe",
                "https://github.com/kelseyde/hobbes-chess-engine/releases/download/4.0/hobbes-linux-avx2",
                "https://github.com/kelseyde/hobbes-chess-engine/releases/download/4.0/hobbes-macos",
                "https://github.com/kelseyde/hobbes-chess-engine/releases/download/4.0/hobbes-windows-avx2.exe",
                "https://github.com/cosmobobak/viridithas/releases/download/v20.0.0/viridithas-20-linux-x86-64-v3",
                "https://github.com/cosmobobak/viridithas/releases/download/v20.0.0/viridithas-20-macos-aarch64",
                "https://github.com/cosmobobak/viridithas/releases/download/v20.0.0/viridithas-20-win-x86-64-v3.exe",
                "https://github.com/thomashuijbregts/Crownd/releases/download/v1.0/crownd_1.0_v3_linux",
                "https://github.com/thomashuijbregts/Crownd/releases/download/v1.0/crownd_1.0_v3.exe",
                "https://github.com/brunocodutra/cinder/releases/download/v0.6.1/cinder-v0.6.1-linux-avx2",
                "https://github.com/brunocodutra/cinder/releases/download/v0.6.1/cinder-v0.6.1-mac-neon",
                "https://github.com/brunocodutra/cinder/releases/download/v0.6.1/cinder-v0.6.1-windows-avx2.exe",
                "https://github.com/Ciekce/Stormphrax/releases/download/v8.0.0/stormphrax-8.0.0-avx2-bmi2",
                "https://github.com/Ciekce/Stormphrax/releases/download/v8.0.0/stormphrax-8.0.0-apple-m1",
                "https://github.com/Ciekce/Stormphrax/releases/download/v8.0.0/stormphrax-8.0.0-avx2-bmi2.exe",
                "https://github.com/jhonnold/berserk/releases/download/14/berserk-14-avx2.exe",
            ]
        );
        for package in packages {
            let folder = releases.join(package.folder());
            let result = package.publish(&folder, b"changed".as_slice(), &PendingWrite::default());
            assert_eq!(result.unwrap_err().to_string(), CORRUPT);
            assert!(!folder.exists());

            fs::create_dir(&folder)?;
            let program = folder.join(package.program);
            fs::write(&program, b"changed")?;
            let expected = if package.supported() {
                CORRUPT
            } else {
                INCOMPATIBLE
            };
            let launch = check_launch(&work, &program);
            assert_eq!(launch.unwrap_err().to_string(), expected);
        }
        Ok(())
    }

    #[test]
    fn release_checks_only_accept_stable_project_tags() {
        let version = |engine: CatalogEngine, tag: &str, prerelease, draft| {
            let response = json!({"tag_name": tag, "prerelease":prerelease, "draft":draft,"assets":[{"url":"https://example.net"}]});
            engine.read_version(response.to_string().as_bytes())
        };
        assert_eq!(
            version(CatalogEngine::Stockfish, "sf_19", false, false),
            Ok("19".into())
        );
        assert_eq!(
            version(CatalogEngine::Lc0, "v0.32.1", false, false),
            Ok("0.32.1".into())
        );
        assert_eq!(
            version(CatalogEngine::PlentyChess, "b-v8.0.0", false, false),
            Ok("8.0.0".into())
        );
        assert!(version(CatalogEngine::PlentyChess, "v8.0.0", false, false).is_err());
        for (engine, tag, expected) in [
            (CatalogEngine::Coda, "v0.9.5", "0.9.5"),
            (CatalogEngine::Hobbes, "4.0", "4.0"),
            (CatalogEngine::Viridithas, "v20.0.0", "20.0.0"),
            (CatalogEngine::Crownd, "v1.0", "1.0"),
            (CatalogEngine::Cinder, "v0.6.1", "0.6.1"),
            (CatalogEngine::Stormphrax, "v8.0.0", "8.0.0"),
            (CatalogEngine::Berserk, "14", "14"),
        ] {
            assert_eq!(version(engine, tag, false, false), Ok(expected.into()));
        }
        assert!(version(CatalogEngine::Coda, "0.9.5", false, false).is_err());
        for tag in ["v4.0", "4.0-rc1", ""] {
            assert!(version(CatalogEngine::Hobbes, tag, false, false).is_err());
        }
        for (tag, pre, draft) in [
            ("v0.33.0-rc1", false, false),
            ("v0.33", true, false),
            ("v0.33", false, true),
            ("sf_19", false, false),
            ("v", false, false),
        ] {
            assert!(version(CatalogEngine::Lc0, tag, pre, draft).is_err());
        }
    }

    #[test]
    fn a_download_cannot_supply_a_source_or_follow_a_foreign_redirect() {
        assert!(
            serde_json::from_value::<EngineAction>(json!({
                "type": "Download", "engine": "https://example.com/engine.exe", "variant":"Universal"
            }))
            .is_err()
        );
        assert!(asset_url("https://release-assets.githubusercontent.com/download").is_ok());
        for location in [
            "http://release-assets.githubusercontent.com/download",
            "https://release-assets.githubusercontent.com.example.com/download",
            "https://release-assets.githubusercontent.com@example.com/download",
            "https://release-assets.githubusercontent.com:9443/download",
        ] {
            assert!(asset_url(location).is_err());
        }
    }

    #[test]
    fn a_standalone_download_must_match_the_reviewed_build() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let root = directory.path().canonicalize()?;
        let invalid = serde_json::from_value::<EngineAction>(json!({
            "type": "Download", "engine": "Reckless", "variant": "Cuda12"
        }))?;
        assert_eq!(invalid.apply(&root).unwrap_err().to_string(), INCOMPATIBLE);
        let package = Package::standalone(
            CatalogEngine::Reckless,
            "test",
            "windows",
            "x86_64",
            &Member {
                name: "test.exe",
                bytes: 3,
                digest: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            },
        );
        let target = root.join(package.folder());
        let publish = |bytes: &[u8]| package.publish(&target, bytes, &PendingWrite::default());
        assert_eq!(publish(b"bad").unwrap_err().to_string(), CORRUPT);
        assert!(!target.exists());
        publish(b"abc")?;
        let program = target.join("test.exe");
        assert_eq!(fs::read(&program)?, b"abc");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(fs::metadata(&program)?.permissions().mode() & 0o777, 0o700);
        }
        package.verify(&target)?;
        fs::write(&program, b"bad")?;
        assert_eq!(package.verify(&target).unwrap_err().to_string(), CORRUPT);
        Ok(())
    }

    #[test]
    fn unix_archives_only_publish_the_named_regular_file() -> io::Result<()> {
        let work = tempfile::tempdir()?;
        let root = work.path().canonicalize()?;
        let package = Package {
            file: "test.tar.gz",
            program: "engine",
            files: &[Member {
                name: "project/engine",
                bytes: 3,
                digest: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            }],
            ..PACKAGES[0]
        };
        let build_archive = |kind| -> io::Result<File> {
            let compressed =
                flate2::write::GzEncoder::new(tempfile::tempfile()?, flate2::Compression::fast());
            let mut archive = tar::Builder::new(compressed);
            let mut header = tar::Header::new_gnu();
            header.set_size(3);
            archive.append_data(&mut header, "project/unlisted", b"bad".as_slice())?;
            header.set_entry_type(kind);
            archive.append_data(&mut header, "project/engine", b"abc".as_slice())?;
            let mut file = archive.into_inner()?.finish()?;
            file.rewind()?;
            Ok(file)
        };
        assert!(
            package
                .unpack(build_archive(tar::EntryType::Symlink)?, None, &root)
                .is_err()
        );
        assert_eq!(root.read_dir()?.count(), 0);
        package.unpack(build_archive(tar::EntryType::Regular)?, None, &root)?;
        assert_eq!(root.read_dir()?.count(), 1);
        assert_eq!(fs::read(root.join("engine"))?, b"abc");
        package.verify(&root)
    }

    #[test]
    fn leela_for_mac_takes_only_the_network_from_the_windows_archive() -> io::Result<()> {
        let package = PACKAGES
            .iter()
            .find(|package| package.engine == CatalogEngine::Lc0 && package.os == "macos")
            .unwrap();
        assert_eq!(
            package.address(package.file),
            "https://github.com/LeelaChessZero/lc0/releases/download/v0.32.0/lc0-v0.32.0-macos_12.6.1"
        );
        assert_eq!(
            package.address(package.network.as_ref().unwrap().file),
            "https://github.com/LeelaChessZero/lc0/releases/download/v0.32.0/lc0-v0.32.0-windows-cpu-dnnl.zip"
        );
        assert_eq!(package.download_bytes(), 29_044_137);

        let work = tempfile::tempdir()?;
        let root = work.path().canonicalize()?;
        let mut archive = zip::ZipWriter::new(tempfile::tempfile()?);
        for (name, bytes) in [("lc0.exe", b"bad"), ("network.pb.gz", b"abc")] {
            archive.start_file(name, zip::write::SimpleFileOptions::default())?;
            archive.write_all(bytes)?;
        }
        let network = archive.finish()?;
        let abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        let package = Package {
            file: "lc0-macos",
            program: "lc0-macos",
            files: Box::leak(Box::new(["lc0-macos", "network.pb.gz"].map(|name| {
                Member {
                    name,
                    bytes: 3,
                    digest: abc,
                }
            }))),
            ..*package
        };
        let mut program = tempfile::tempfile()?;
        program.write_all(b"abc")?;
        program.rewind()?;
        package.unpack(program, Some(network), &root)?;
        assert_eq!(root.read_dir()?.count(), 2);
        assert_eq!(fs::read(root.join("lc0-macos"))?, b"abc");
        assert_eq!(fs::read(root.join("network.pb.gz"))?, b"abc");
        package.verify(&root)
    }

    #[test]
    fn corrupted_downloads_leave_nothing_and_a_retry_never_overwrites() -> io::Result<()> {
        let work = tempfile::tempdir()?;
        let root = work.path().canonicalize()?;
        let path = root.join("test");
        let mut archive = zip::ZipWriter::new(io::Cursor::new(Vec::new()));
        archive.start_file("test", zip::write::SimpleFileOptions::default())?;
        archive.write_all(b"abc")?;
        archive.start_file("../unexpected", zip::write::SimpleFileOptions::default())?;
        archive.write_all(b"bad")?;
        let bytes = archive.finish()?.into_inner();
        let package = Package {
            engine: CatalogEngine::Stockfish,
            version: "test",
            variant: EngineVariant::Universal,
            file: "test.zip",
            os: "test",
            arch: "test",
            program: "test",
            network: None,
            bytes: u32::try_from(bytes.len()).map_err(io::Error::other)?,
            digest: Box::leak(hex::encode(Sha256::digest(&bytes)).into_boxed_str()),
            files: &[Member {
                name: "test",
                bytes: 3,
                digest: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            }],
        };
        let mut damaged = bytes.clone();
        damaged[0] ^= 1;
        for data in [
            b"".as_slice(),
            &bytes[..bytes.len() - 1],
            damaged.as_slice(),
        ] {
            assert_eq!(
                package
                    .publish(&path, data, &PendingWrite::default())
                    .unwrap_err()
                    .to_string(),
                CORRUPT
            );
            assert_eq!(root.read_dir()?.count(), 0);
        }
        let cancelled = PendingWrite::default();
        cancelled.abandon();
        assert_eq!(
            package
                .publish(&path, bytes.as_slice(), &cancelled)
                .unwrap_err()
                .kind(),
            io::ErrorKind::Interrupted
        );
        let mut extra = bytes.clone();
        extra.extend_from_slice(b"abcd");
        let mut excess = extra.as_slice();
        assert!(
            package
                .publish(&path, &mut excess, &PendingWrite::default())
                .is_err()
        );
        assert_eq!(excess, b"bcd");
        assert_eq!(root.read_dir()?.count(), 0);
        let alternate = work.path().join("alternate");
        fs::create_dir(&alternate)?;
        let other = alternate.join("..").join("unexpected");
        assert!(
            package
                .publish(&other, bytes.as_slice(), &PendingWrite::default())
                .is_err()
        );
        assert!(!root.join("unexpected").exists());
        fs::remove_dir(&alternate)?;
        package.publish(&path, bytes.as_slice(), &PendingWrite::default())?;
        assert_eq!(fs::read(path.join("test"))?, b"abc");
        package.verify(&path)?;
        fs::write(path.join("test"), "different")?;
        assert!(package.verify(&path).is_err());
        assert!(
            package
                .publish(&path, bytes.as_slice(), &PendingWrite::default())
                .is_err()
        );
        assert_eq!(fs::read(path.join("test"))?, b"different");
        assert_eq!(root.read_dir()?.count(), 1);
        Ok(())
    }

    #[test]
    fn a_changed_release_is_rejected_by_every_launch_path_and_left_intact() -> io::Result<()> {
        let _serial = INSTALL_TEST.lock().unwrap();
        let Some(package) = CatalogEngine::Stockfish.compatible().next() else {
            return Ok(());
        };
        let directory = tempfile::tempdir()?;
        let work = directory.path().canonicalize()?;
        let folder = work.join("engines/releases").join(package.folder());
        fs::create_dir_all(&folder)?;
        let path = folder.join(package.program);
        fs::write(&path, b"changed")?;
        let download = || {
            EngineAction::Download {
                engine: package.engine,
                variant: package.variant,
            }
            .apply(&work)
        };
        assert!(
            download()
                .unwrap_err()
                .to_string()
                .contains("already exists")
        );
        assert!(!work.join("engines.json").exists());
        fs::write(work.join("engines.json"), serde_json::to_vec(&[&path])?)?;
        assert_eq!(
            engines::program_to_start(&work, None)
                .unwrap_err()
                .to_string(),
            CORRUPT
        );
        let test = EngineAction::Test { path: path.clone() }.apply(&work)?;
        assert_eq!(
            json!(test)[0]["test"],
            json!({"type":"Failed","message":CORRUPT})
        );
        assert_eq!(
            EngineAction::Settings { path: path.clone() }
                .apply(&work)
                .unwrap_err()
                .to_string(),
            CORRUPT
        );
        assert_eq!(fs::read(path)?, b"changed");
        assert_eq!(EngineAction::List.apply(&work)?.len(), 1);
        Ok(())
    }
}
