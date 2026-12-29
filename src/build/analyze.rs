//! Static analysis of app source with the Oxc parser: one parse yields the
//! module's export names, literal config exports, and security-policy violations.

use std::{
    collections::BTreeMap,
    fmt,
    path::{Path, PathBuf},
};

use crate::config::Capability;
use anyhow::{Result, bail};
use oxc::{
    allocator::Allocator,
    ast::ast::*,
    ast_visit::{Visit, walk},
    parser::Parser,
    span::{SourceType, Span},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rule {
    Eval,
    NewFunction,
    InternalImport,
    RemoteImport,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Violation {
    pub file: String,
    pub line: usize,
    pub column: usize,
    pub rule: Rule,
    pub message: String,
}

impl fmt::Display for Violation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}:{}: {}", self.file, self.line, self.column, self.message)
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct Policy {
    pub allow_eval: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Literal {
    Number(f64),
    Bool(bool),
}

#[derive(Debug, Default)]
pub struct Analysis {
    /// Export names; the default export is `"default"`.
    pub exports: Vec<String>,
    /// `export const name = <number|boolean literal>`.
    pub literals: BTreeMap<String, Literal>,
    pub violations: Vec<Violation>,
    /// Specifiers of `import("literal")` expressions: what the module lazy-loads.
    pub dynamic_imports: Vec<String>,
}

impl Analysis {
    pub fn has(&self, name: &str) -> bool {
        self.exports.iter().any(|e| e == name)
    }
    pub fn number(&self, name: &str) -> Option<f64> {
        match self.literals.get(name) {
            Some(Literal::Number(n)) => Some(*n),
            _ => None,
        }
    }
    pub fn flag(&self, name: &str) -> bool {
        matches!(self.literals.get(name), Some(Literal::Bool(true)))
    }
}

/// Specifiers app code may never import: engine internals and generated files.
pub fn is_internal_specifier(spec: &str) -> bool {
    spec.starts_with("ext:") || spec.starts_with("forge:internal") || spec.contains(".forge/generated")
}

/// Case-insensitive file systems (macOS, Windows): `.FORGE` is `.forge` there.
pub const FOLD_PATH_CASE: bool = cfg!(any(target_os = "macos", target_os = "windows"));

/// Whether `path` is `dir` or inside it, by components; `fold` compares them case-insensitively.
/// Both should be canonical (or lexically normalized) already.
pub fn path_is_under(path: &Path, dir: &Path, fold: bool) -> bool {
    if !fold {
        return path.starts_with(dir);
    }
    let lower = |p: &Path| PathBuf::from(p.to_string_lossy().to_lowercase());
    lower(path).starts_with(lower(dir))
}

/// 1-based line and column (in characters) of a byte offset.
fn line_col(source: &str, offset: usize) -> (usize, usize) {
    let mut end = offset.min(source.len());
    while !source.is_char_boundary(end) {
        end -= 1;
    }
    let before = &source[..end];
    let line = before.bytes().filter(|b| *b == b'\n').count() + 1;
    let column = before.rfind('\n').map_or(before, |i| &before[i + 1..]).chars().count() + 1;
    (line, column)
}

pub fn analyze(file: &str, source: &str, policy: Policy) -> Result<Analysis> {
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(Path::new(file)).unwrap_or_else(|_| SourceType::tsx());
    let parsed = Parser::new(&allocator, source, source_type).parse();
    if parsed.fatal_error || parsed.diagnostics.has_errors() {
        let Some(err) = parsed.diagnostics.errors().next() else { bail!("{file}: syntax error") };
        let at = err.labels.first().map(|l| line_col(source, l.offset() as usize));
        match at {
            Some((line, col)) => bail!("{file}:{line}:{col}: {}", err.message),
            None => bail!("{file}: {}", err.message),
        }
    }

    let mut out = Analysis::default();
    for stmt in &parsed.program.body {
        match stmt {
            Statement::ExportDefaultDeclaration(_) => out.exports.push("default".into()),
            Statement::ExportNamedDeclaration(decl) if !decl.export_kind.is_type() => {
                out.exports.extend(
                    decl.specifiers.iter().filter(|s| !s.export_kind.is_type()).map(|s| s.exported.name().to_string()),
                );
            }
            Statement::ExportFromDeclaration(decl) if !decl.export_kind.is_type() => {
                out.exports.extend(
                    decl.specifiers.iter().filter(|s| !s.export_kind.is_type()).map(|s| s.exported.name().to_string()),
                );
            }
            Statement::ExportDeclaration(decl) => match &decl.declaration {
                Declaration::FunctionDeclaration(f) => out.exports.extend(f.id.as_ref().map(|id| id.name.to_string())),
                Declaration::ClassDeclaration(c) => out.exports.extend(c.id.as_ref().map(|id| id.name.to_string())),
                Declaration::VariableDeclaration(v) => {
                    for d in &v.declarations {
                        out.exports.extend(d.id.get_binding_identifiers().iter().map(|id| id.name.to_string()));
                        if let (Some(id), Some(init)) = (d.id.get_binding_identifier(), &d.init) {
                            let lit = match init.without_parentheses() {
                                Expression::NumericLiteral(n) => Some(Literal::Number(n.value)),
                                Expression::BooleanLiteral(b) => Some(Literal::Bool(b.value)),
                                _ => None,
                            };
                            out.literals.extend(lit.map(|l| (id.name.to_string(), l)));
                        }
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }

    let mut scan = Scan { file, source, policy, out: &mut out.violations, dynamic_imports: Vec::new() };
    scan.visit_program(&parsed.program);
    out.dynamic_imports = scan.dynamic_imports;
    Ok(out)
}

struct Scan<'s> {
    file: &'s str,
    source: &'s str,
    policy: Policy,
    out: &'s mut Vec<Violation>,
    dynamic_imports: Vec<String>,
}

impl Scan<'_> {
    fn report(&mut self, span: Span, rule: Rule, message: String) {
        let (line, column) = line_col(self.source, span.start as usize);
        self.out.push(Violation { file: self.file.to_string(), line, column, rule, message });
    }

    fn check_specifier(&mut self, span: Span, spec: Option<&str>) {
        let Some(spec) = spec else { return };
        if is_internal_specifier(spec) {
            self.report(
                span,
                Rule::InternalImport,
                format!("`{spec}` is internal to Forge and cannot be imported from app code"),
            );
        } else if ["http:", "https:", "data:", "blob:"].iter().any(|p| spec.starts_with(p)) {
            self.report(
                span,
                Rule::RemoteImport,
                format!("remote import `{spec}` is denied: dependencies must be bundled"),
            );
        }
    }

    fn check_function_ctor(&mut self, callee: &Expression<'_>, span: Span) {
        if self.policy.allow_eval {
            return;
        }
        if let Expression::Identifier(id) = callee.without_parentheses()
            && id.name == "Function"
        {
            self.report(
                span,
                Rule::NewFunction,
                "`new Function` compiles code from strings and is denied (security.allowEval)".into(),
            );
        }
    }
}

impl<'a> Visit<'a> for Scan<'_> {
    // Any reference to `eval` is the global: ES modules cannot bind that name.
    fn visit_identifier_reference(&mut self, it: &IdentifierReference<'a>) {
        if !self.policy.allow_eval && it.name == "eval" {
            self.report(it.span, Rule::Eval, "`eval` is denied (security.allowEval)".into());
        }
    }

    fn visit_static_member_expression(&mut self, it: &StaticMemberExpression<'a>) {
        if !self.policy.allow_eval
            && it.property.name == "eval"
            && let Expression::Identifier(obj) = it.object.without_parentheses()
            && matches!(obj.name.as_str(), "globalThis" | "window" | "self")
        {
            self.report(it.span, Rule::Eval, "`eval` is denied (security.allowEval)".into());
        }
        walk::walk_static_member_expression(self, it);
    }

    fn visit_new_expression(&mut self, it: &NewExpression<'a>) {
        self.check_function_ctor(&it.callee, it.span);
        walk::walk_new_expression(self, it);
    }

    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        self.check_function_ctor(&it.callee, it.span);
        walk::walk_call_expression(self, it);
    }

    fn visit_import_declaration(&mut self, it: &ImportDeclaration<'a>) {
        self.check_specifier(it.source.span, it.source.value.as_str());
    }

    fn visit_export_from_declaration(&mut self, it: &ExportFromDeclaration<'a>) {
        self.check_specifier(it.source.span, it.source.value.as_str());
    }

    fn visit_export_all_declaration(&mut self, it: &ExportAllDeclaration<'a>) {
        self.check_specifier(it.source.span, it.source.value.as_str());
    }

    fn visit_import_expression(&mut self, it: &ImportExpression<'a>) {
        match it.source.without_parentheses() {
            Expression::StringLiteral(s) => {
                self.check_specifier(s.span, s.value.as_str());
                self.dynamic_imports.extend(s.value.as_str().map(str::to_string));
            }
            // import(`https://…`): a template without substitutions is a literal too.
            Expression::TemplateLiteral(t) if t.expressions.is_empty() && t.quasis.len() == 1 => {
                self.check_specifier(t.span, t.quasis[0].value.cooked.as_ref().and_then(|c| c.as_str()));
            }
            _ => {}
        }
        walk::walk_import_expression(self, it);
    }
}

/// Host op families (`server.capabilities`) a module appears to use. Best effort: it reads
/// globals, `forge:*` imports and `env` lookups, so a shadowing local can over-report.
pub fn capability_uses(file: &str, source: &str) -> Result<std::collections::BTreeSet<Capability>> {
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(Path::new(file)).unwrap_or_else(|_| SourceType::tsx());
    let parsed = Parser::new(&allocator, source, source_type).parse();
    if parsed.fatal_error || parsed.diagnostics.has_errors() {
        bail!("{file}: syntax error");
    }
    struct Uses(std::collections::BTreeSet<Capability>);
    impl<'a> Visit<'a> for Uses {
        fn visit_identifier_reference(&mut self, it: &IdentifierReference<'a>) {
            match it.name.as_str() {
                "fetch" => self.0.insert(Capability::Fetch),
                "setTimeout" | "setInterval" => self.0.insert(Capability::Timers),
                "crypto" => self.0.insert(Capability::Random),
                _ => false,
            };
        }
        fn visit_static_member_expression(&mut self, it: &StaticMemberExpression<'a>) {
            let object = match it.object.without_parentheses() {
                Expression::Identifier(id) => Some(id.name.as_str()),
                _ => None,
            };
            match (object, it.property.name.as_str()) {
                (Some("Math"), "random") => {
                    self.0.insert(Capability::Random);
                }
                (Some("process"), "env") => {}
                (_, "env") if !matches!(it.object.without_parentheses(), Expression::ImportMeta(_)) => {
                    self.0.insert(Capability::Env);
                }
                _ => {}
            }
            walk::walk_static_member_expression(self, it);
        }
        fn visit_binding_property(&mut self, it: &BindingProperty<'a>) {
            if matches!(&it.key, PropertyKey::StaticIdentifier(k) if k.name == "env") {
                self.0.insert(Capability::Env);
            }
            walk::walk_binding_property(self, it);
        }
        fn visit_import_declaration(&mut self, it: &ImportDeclaration<'a>) {
            let caps: &[Capability] = match it.source.value.as_str() {
                Some("forge:cache") => &[Capability::Cache],
                Some("forge:realtime") => &[Capability::Realtime],
                Some("forge:ai") => &[Capability::Fetch],
                Some("forge:n8n") => &[Capability::Fetch, Capability::Timers],
                _ => &[],
            };
            self.0.extend(caps.iter().copied());
        }
    }
    let mut uses = Uses(Default::default());
    uses.visit_program(&parsed.program);
    let exports_socket = analyze(file, source, Policy { allow_eval: true })?.has("socket");
    if exports_socket {
        uses.0.insert(Capability::Realtime);
    }
    Ok(uses.0)
}

const CAPABILITY_SUMMARY: &str = "server.capabilities: uses ";

/// Whether a [`capability_report`] line is the summary: a note, not a warning. Only the lines
/// about undeclared families are warnings.
pub fn is_capability_summary(line: &str) -> bool {
    line.starts_with(CAPABILITY_SUMMARY)
}

/// `server.capabilities`: what app code appears to use against what it declares (best effort).
/// The first line is the summary ([`is_capability_summary`]), then one per undeclared family.
pub fn capability_report(project: &crate::config::Project) -> Result<Vec<String>> {
    let Some(declared) = &project.config.server.capabilities else { return Ok(Vec::new()) };
    fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                if entry.file_name() != "node_modules" {
                    walk(&path, out);
                }
            } else if path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| matches!(e, "js" | "jsx" | "ts" | "tsx" | "mjs" | "mts"))
            {
                out.push(path);
            }
        }
    }
    let mut files = Vec::new();
    walk(&project.app_dir(), &mut files);
    files.sort();
    let mut first: std::collections::BTreeMap<Capability, String> = Default::default();
    for file in files {
        let rel = file.strip_prefix(&project.root).unwrap_or(&file).to_string_lossy().replace('\\', "/");
        let source = std::fs::read_to_string(&file)?;
        for cap in capability_uses(&rel, &source)? {
            first.entry(cap).or_insert_with(|| rel.clone());
        }
    }
    let list = |caps: &mut dyn Iterator<Item = Capability>| {
        let mut v: Vec<&str> = caps.map(|c| c.as_str()).collect();
        v.sort_unstable();
        v.dedup();
        if v.is_empty() { "nothing".to_string() } else { v.join(", ") }
    };
    let mut out = vec![format!(
        "{CAPABILITY_SUMMARY}{}; declares {}",
        list(&mut first.keys().copied()),
        list(&mut declared.iter().copied())
    )];
    for (cap, file) in &first {
        if !declared.contains(cap) {
            out.push(format!(
                "server code appears to use `{}`, which server.capabilities does not declare ({file})",
                cap.as_str()
            ));
        }
    }
    Ok(out)
}

/// A `new URL("./relative", import.meta.url)` expression: byte range and specifier.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssetUrl {
    pub start: usize,
    pub end: usize,
    pub specifier: String,
    /// The first argument of `new Worker(…, { type: "module" })`.
    pub module_worker: bool,
}

/// Find every `new URL("./x" | "../x", import.meta.url)` in a module (workers, wasm, models…).
pub fn find_asset_urls(file: &str, source: &str) -> Result<Vec<AssetUrl>> {
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(Path::new(file)).unwrap_or_else(|_| SourceType::tsx());
    let parsed = Parser::new(&allocator, source, source_type).parse();
    if parsed.fatal_error || parsed.diagnostics.has_errors() {
        bail!("{file}: syntax error");
    }
    struct Finder(Vec<AssetUrl>, Vec<u32>);
    impl<'a> Visit<'a> for Finder {
        fn visit_new_expression(&mut self, it: &NewExpression<'a>) {
            let is_worker =
                matches!(it.callee.without_parentheses(), Expression::Identifier(id) if id.name == "Worker");
            if is_worker
                && let (Some(Expression::NewExpression(url)), Some(Expression::ObjectExpression(options))) = (
                    it.arguments.first().and_then(|a| a.as_expression()),
                    it.arguments.get(1).and_then(|a| a.as_expression()),
                )
                && options.properties.iter().any(|p| {
                    matches!(p, ObjectPropertyKind::ObjectProperty(p)
                        if p.key.static_name().is_some_and(|k| k == "type")
                            && matches!(&p.value, Expression::StringLiteral(v) if v.value == "module"))
                })
            {
                self.1.push(url.span.start);
            }
            let is_url = matches!(it.callee.without_parentheses(), Expression::Identifier(id) if id.name == "URL");
            if is_url && it.arguments.len() == 2 {
                let spec = match it.arguments[0].as_expression() {
                    Some(Expression::StringLiteral(s)) => s.value.as_str().map(str::to_string),
                    _ => None,
                };
                let base_is_meta_url = matches!(
                    it.arguments[1].as_expression(),
                    Some(Expression::StaticMemberExpression(m))
                        if m.property.name == "url" && matches!(m.object.without_parentheses(), Expression::ImportMeta(_))
                );
                if let (Some(spec), true) = (spec, base_is_meta_url)
                    && (spec.starts_with("./") || spec.starts_with("../"))
                {
                    let module_worker = self.1.contains(&it.span.start);
                    let (start, end) = (it.span.start as usize, it.span.end as usize);
                    self.0.push(AssetUrl { start, end, specifier: spec, module_worker });
                    return;
                }
            }
            walk::walk_new_expression(self, it);
        }
    }
    let mut finder = Finder(Vec::new(), Vec::new());
    finder.visit_program(&parsed.program);
    Ok(finder.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules(src: &str) -> Vec<Rule> {
        analyze("app/page.tsx", src, Policy::default()).unwrap().violations.into_iter().map(|v| v.rule).collect()
    }

    #[test]
    fn counts_literal_dynamic_imports() {
        let specs = |src: &str| analyze("app/page.js", src, Policy::default()).unwrap().dynamic_imports;
        assert_eq!(specs("export const f = () => import('./heavy.js');"), ["./heavy.js"]);
        assert!(specs("const a = import(`./x.js`); const b = import(name); import './c.js';").is_empty());
        assert_eq!(specs("x ? import('./a.js') : import(\"pkg\");"), ["./a.js", "pkg"]);
    }

    #[test]
    fn denies_eval() {
        assert_eq!(rules("const x = eval('1+1');"), [Rule::Eval]);
        assert_eq!(rules("const x = (0, eval)('1');"), [Rule::Eval]);
        assert_eq!(rules("globalThis.eval('1');"), [Rule::Eval]);
    }

    #[test]
    fn denies_new_function() {
        assert_eq!(rules("const f = new Function('a', 'return a');"), [Rule::NewFunction]);
        assert_eq!(rules("const f = Function('return 1');"), [Rule::NewFunction]);
    }

    #[test]
    fn denies_internal_imports() {
        assert_eq!(rules("import x from 'ext:forge_runtime/ops.js';"), [Rule::InternalImport]);
        assert_eq!(rules("export * from 'ext:forge_cache';"), [Rule::InternalImport]);
        assert_eq!(rules("const m = await import('forge:internal/server');"), [Rule::InternalImport]);
        assert_eq!(rules("import x from '../.forge/generated/runtime/server.js';"), [Rule::InternalImport]);
    }

    #[test]
    fn template_literal_dynamic_imports_are_checked_too() {
        assert_eq!(rules("const m = import(`https://cdn.example/x.js`);"), [Rule::RemoteImport]);
        assert_eq!(rules("const m = import(`../.forge/generated/runtime/store.js`);"), [Rule::InternalImport]);
        assert_eq!(rules("const m = import(`./${name}.js`);"), []);
    }

    #[test]
    fn paths_under_a_directory_with_and_without_case_folding() {
        let gen_dir = Path::new("/p/.forge/generated");
        assert!(path_is_under(Path::new("/p/.forge/generated/runtime/store.js"), gen_dir, false));
        assert!(path_is_under(gen_dir, gen_dir, false));
        assert!(!path_is_under(Path::new("/p/.forge/generated-x/a.js"), gen_dir, false));
        assert!(!path_is_under(Path::new("/p/.FORGE/generated/a.js"), gen_dir, false));
        assert!(path_is_under(Path::new("/p/.FORGE/Generated/a.js"), gen_dir, true));
        assert!(!path_is_under(Path::new("/p/app/a.js"), gen_dir, true));
    }

    #[test]
    fn denies_remote_imports() {
        assert_eq!(rules("import x from 'https://cdn.example.com/x.js';"), [Rule::RemoteImport]);
        assert_eq!(rules("const m = await import('data:text/javascript,1');"), [Rule::RemoteImport]);
    }

    #[test]
    fn ignores_strings_comments_and_lookalikes() {
        let src = r#"
            // eval("nope")
            const a = "eval('x') new Function('y') ext:forge";
            const b = `import 'ext:forge_x'`;
            const evaluate = (x: number) => x; evaluate(1);
            const ok = obj.eval; const isFn = f instanceof Function;
            import { useData } from "forge:data";
        "#;
        assert_eq!(rules(src), []);
    }

    #[test]
    fn policy_can_allow_eval_but_never_internal_imports() {
        let a = analyze("a.js", "eval('1'); new Function('x'); import 'ext:x';", Policy { allow_eval: true }).unwrap();
        assert_eq!(a.violations.iter().map(|v| v.rule).collect::<Vec<_>>(), [Rule::InternalImport]);
    }

    #[test]
    fn finds_asset_urls() {
        let src = "const w = new Worker(new URL('./sim.worker.ts', import.meta.url), { type: 'module' });\n\
                   const m = new URL(\"../models/net.onnx\", import.meta.url);\n\
                   const skip1 = new URL('https://x', import.meta.url);\n\
                   const skip2 = new URL('./a.js', location.href);\n\
                   const skip3 = new URL(name, import.meta.url);";
        let found = find_asset_urls("app/x.ts", src).unwrap();
        let specs: Vec<_> = found.iter().map(|f| f.specifier.as_str()).collect();
        assert_eq!(specs, ["./sim.worker.ts", "../models/net.onnx"]);
        assert_eq!(&src[found[0].start..found[0].end], "new URL('./sim.worker.ts', import.meta.url)");
        assert_eq!(found.iter().map(|f| f.module_worker).collect::<Vec<_>>(), [true, false]);
        let kinds =
            |src: &str| find_asset_urls("a.js", src).unwrap().iter().map(|f| f.module_worker).collect::<Vec<_>>();
        assert_eq!(kinds("new Worker(new URL('./w.js', import.meta.url))"), [false]);
        assert_eq!(kinds("new Worker(new URL('./w.js', import.meta.url), { type: 'classic' })"), [false]);
        assert_eq!(
            kinds("new Worker(new URL('./w.js', import.meta.url), { \"type\": \"module\", name: 'py' })"),
            [true]
        );
        assert_eq!(kinds("new SharedWorker(new URL('./w.js', import.meta.url), { type: 'module' })"), [false]);
    }

    #[test]
    fn reports_position() {
        let v = &analyze("app/x.js", "const a = 1;\n  eval('x');", Policy::default()).unwrap().violations[0];
        assert_eq!((v.line, v.column), (2, 3));
        assert!(v.to_string().starts_with("app/x.js:2:3: "));
    }

    #[test]
    fn collects_exports_and_literals() {
        let a = analyze(
            "app/page.tsx",
            r#"
            export default function Page() { return <main/>; }
            export const revalidate = 60;
            export const streaming = true;
            export const meta = { title: "x" };
            export function mount(el: HTMLElement) {}
            export type Props = { a: number };
            const hidden = 1; export { hidden as shown };
            "#,
            Policy::default(),
        )
        .unwrap();
        assert_eq!(a.exports, ["default", "revalidate", "streaming", "meta", "mount", "shown"]);
        assert_eq!(a.number("revalidate"), Some(60.0));
        assert!(a.flag("streaming"));
        assert!(a.has("mount") && !a.has("Props"));
    }

    #[test]
    fn syntax_errors_are_reported_with_position() {
        let e =
            analyze("app/page.jsx", "const ok = 1;\nexport default function Home( {", Policy::default()).unwrap_err();
        assert!(e.to_string().starts_with("app/page.jsx:2:"), "{e}");
    }
}
