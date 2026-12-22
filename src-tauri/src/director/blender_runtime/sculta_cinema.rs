//! Numeric, local-space profiles for the movie renderer. Matching Three.js transforms
//! and materials remain in the host. The CLI never receives names or text from a model.
use super::{GeometrySet, HashSet, INVALID};
use serde::Deserialize;

type Point = [f64; 2];

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Profile {
    Extrude { profile: Vec<Point>, height: f64 },
    Lathe { profile: Vec<Point> },
    Loft { sections: Vec<(f64, Vec<Point>)> },
}

fn coordinate(v: f64) -> bool {
    v.is_finite() && v.abs() <= 64.0
}

fn outline(points: &[Point], invert_z: bool) -> Result<String, &'static str> {
    if !(2..=32).contains(&points.len())
        || points.iter().flatten().any(|&v| !coordinate(v))
        || points.windows(2).any(|pair| pair[0] == pair[1])
    {
        return Err(INVALID);
    }
    let values: Vec<_> = points
        .iter()
        .map(|&[x, y]| format!("({x},{})", if invert_z { -y } else { y }))
        .collect();
    Ok(format!("[{}]", values.join(",")))
}

fn solid(profile: &Profile) -> Result<String, &'static str> {
    match profile {
        Profile::Extrude { profile, height } => {
            if profile.len() < 3 || !(0.005..=64.0).contains(height) {
                return Err(INVALID);
            }
            // Sculta GLB maps (x, y, z) to (x, z, -y).
            let points = outline(profile, true)?;
            let half = height * 0.5;
            Ok(format!("extrude2d({points},-{half},{half})"))
        }
        Profile::Lathe { profile } => {
            if profile.iter().any(|p| p[0] <= 0.)
                || profile.windows(2).any(|pair| pair[1][1] <= pair[0][1])
            {
                return Err(INVALID);
            }
            let points = outline(profile, false)?;
            Ok(format!("revolve({points},segs=40)"))
        }
        Profile::Loft { sections } => {
            if !(2..=12).contains(&sections.len())
                || sections[0].1.len() < 3
                || sections.windows(2).any(|s| s[1].0 <= s[0].0)
            {
                return Err(INVALID);
            }
            let mut rings = Vec::with_capacity(sections.len());
            for (z, ring) in sections {
                if !coordinate(*z) || ring.len() != sections[0].1.len() {
                    return Err(INVALID);
                }
                rings.push(format!("({z},{})", outline(ring, false)?));
            }
            // XY cross sections laid out down the local Z axis in Three.js.
            Ok(format!("loft([{}]) | rot(90,0,0)", rings.join(",")))
        }
    }
}

impl GeometrySet for Vec<Profile> {
    fn program(&self) -> Result<String, &'static str> {
        if !(1..=96).contains(&self.len()) {
            return Err(INVALID);
        }
        let mut script = String::new();
        for (i, profile) in self.iter().enumerate() {
            let shape = solid(profile)?;
            script.push_str(&format!("prop_m{i} = {shape} | pivot(\"center\")\n"));
            if script.len() > 256 * 1024 {
                return Err(INVALID);
            }
        }
        Ok(script)
    }

    fn expected_names(&self) -> HashSet<String> {
        (0..self.len()).map(|i| format!("prop_m{i}")).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn profiles() -> Value {
        json!([
            {"kind":"extrude","profile":[[-1,0],[1,0],[0,2]],"height":0.2},
            {"kind":"loft","sections":[[-2,[[0,0],[1,0],[0,1]]],[1,[[0,0],[2,0],[0,1]]]]},
            {"kind":"lathe","profile":[[0.2,-1],[0.4,0],[0.3,1]]}
        ])
    }

    #[test]
    fn compiles_fixed_transforms_and_limits_native_work() {
        let shapes = serde_json::from_value::<Vec<Profile>>(profiles()).unwrap();
        let program = shapes.program().unwrap();
        assert_eq!(program.lines().count(), 3);
        assert!(program.contains("prop_m0 = extrude2d([(-1,-0),(1,-0),(0,-2)],-0.1,0.1)"));
        assert!(program.contains("| rot(90,0,0)"));
        assert!(program.contains("revolve("));
        for bad in [
            json!([]),
            json!(vec![profiles()[0].clone(); 97]),
            json!([{"kind":"script","code":"eval()"}]),
            json!([{"kind":"extrude","height":1,"profile":[[0,0],[2,0],[0,2]],"file":"a"}]),
            json!([{"kind":"extrude","height":1,"profile":[[0,0],[0,1],[99,2]]}]),
            json!([{"kind":"extrude","height":0,"profile":[[0,0],[0,1],[1,2]]}]),
            json!([{"kind":"lathe","profile":[[1,2],[1,1]]}]),
            json!([{"kind":"loft","sections":[[1,[[0,0],[1,0],[0,1]]],[2,[[0,0],[1,0]]]]}]),
        ] {
            assert!(serde_json::from_value::<Vec<Profile>>(bad)
                .map_or(true, |shapes| shapes.program().is_err()));
        }
    }

    #[test]
    fn real_cinema_glb_is_named_and_bounded_when_available() {
        use super::super::{installation, render, word};
        use std::{fs, sync::atomic::AtomicBool};
        let Some(mut cli) = installation() else {
            return;
        };
        if let Some(path) = std::env::var_os("AI_CANVAS_SCULTA_TEST_CLI") {
            cli.path = path.into();
        } else if cli.read_cli().is_err() {
            return;
        }
        let id = u64::from_le_bytes(crate::secure_random::random_bytes().unwrap());
        let root = std::env::temp_dir().join(format!("cinema-test-{id}"));
        fs::create_dir(&root).unwrap();
        let shapes = serde_json::from_value::<Vec<Profile>>(profiles()).unwrap();
        let (glb, _) = render(&root, &cli, &shapes, &AtomicBool::new(false)).unwrap();
        let meta: Value = serde_json::from_slice(&glb[20..20 + word(&glb, 12).unwrap()]).unwrap();
        assert_eq!(meta["nodes"].as_array().unwrap().len(), 3);
        assert_eq!(meta["meshes"].as_array().unwrap().len(), 3);
        println!("Cinema native {id} meshes=3 bytes={}", glb.len());
        fs::remove_dir(root.join("jobs")).unwrap();
        fs::remove_dir(root).unwrap();
    }
}
