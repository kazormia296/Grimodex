use std::fs;
use std::path::{Path, PathBuf};

fn rust_files(directory: &Path, files: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(directory).expect("read Rust source directory") {
        let path = entry.expect("read directory entry").path();
        if path.is_dir() {
            rust_files(&path, files);
        } else if path.extension().is_some_and(|extension| extension == "rs") {
            files.push(path);
        }
    }
}

// コメントと文字列・文字リテラルの中身を空白に置き換えた写しを返す。長さと改行は保つ。
fn code_only(source: &str) -> String {
    let bytes = source.as_bytes();
    let mut view = bytes.to_vec();
    let mut index = 0;
    while index < bytes.len() {
        let (from, to, next) = match bytes[index] {
            b'/' if bytes[index..].starts_with(b"//") => {
                let end = line_comment_end(bytes, index);
                (index, end, end)
            }
            b'/' if bytes[index..].starts_with(b"/*") => {
                let end = block_comment_end(bytes, index);
                (index, end, end)
            }
            b'"' => string_literal(bytes, index),
            b'r' => raw_string(bytes, index).unwrap_or((index, index, index + 1)),
            b'\'' => char_literal(bytes, index).unwrap_or((index, index, index + 1)),
            _ => (index, index, index + 1),
        };
        blank(&mut view, from, to);
        index = next;
    }
    String::from_utf8(view).expect("blanking keeps UTF-8")
}

fn blank(view: &mut [u8], from: usize, to: usize) {
    if let Some(region) = view.get_mut(from..to) {
        for byte in region {
            if *byte != b'\n' {
                *byte = b' ';
            }
        }
    }
}

fn line_comment_end(bytes: &[u8], start: usize) -> usize {
    bytes[start..]
        .iter()
        .position(|&byte| byte == b'\n')
        .map_or(bytes.len(), |offset| start + offset)
}

fn block_comment_end(bytes: &[u8], start: usize) -> usize {
    let mut depth = 0usize;
    let mut index = start;
    while index < bytes.len() {
        if bytes[index..].starts_with(b"/*") {
            depth += 1;
            index += 2;
        } else if bytes[index..].starts_with(b"*/") {
            depth -= 1;
            index += 2;
            if depth == 0 {
                return index;
            }
        } else {
            index += 1;
        }
    }
    bytes.len()
}

// 戻り値は (中身の始まり, 閉じ引用符の位置, 次の位置)。
fn string_literal(bytes: &[u8], quote: usize) -> (usize, usize, usize) {
    let content = quote + 1;
    let mut index = content;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => index += 2,
            b'"' => return (content, index, index + 1),
            _ => index += 1,
        }
    }
    (content, bytes.len(), bytes.len())
}

// 戻り値は (中身の始まり, 閉じ引用符の位置, 次の位置)。`r"…"` と `r#"…"#` の形。
fn raw_string(bytes: &[u8], start: usize) -> Option<(usize, usize, usize)> {
    let hashes = bytes[start + 1..]
        .iter()
        .take_while(|&&byte| byte == b'#')
        .count();
    let quote = start + 1 + hashes;
    if bytes.get(quote) != Some(&b'"') {
        return None;
    }
    let content = quote + 1;
    let mut index = content;
    while index < bytes.len() {
        let close_end = index + 1 + hashes;
        if bytes[index] == b'"'
            && close_end <= bytes.len()
            && bytes[index + 1..close_end].iter().all(|&byte| byte == b'#')
        {
            return Some((content, index, close_end));
        }
        index += 1;
    }
    Some((content, bytes.len(), bytes.len()))
}

// 文字リテラルなら (中身の始まり, 閉じ引用符の位置, 次の位置)。ライフタイムなら None。
fn char_literal(bytes: &[u8], quote: usize) -> Option<(usize, usize, usize)> {
    let content = quote + 1;
    let first = *bytes.get(content)?;
    if first == b'\\' {
        let mut index = content + 2;
        while index < bytes.len() && bytes[index] != b'\'' {
            index += 1;
        }
        let close = index.min(bytes.len());
        return Some((content, close, (close + 1).min(bytes.len())));
    }
    let width = match first {
        0x00..=0x7F => 1,
        0xC0..=0xDF => 2,
        0xE0..=0xEF => 3,
        _ => 4,
    };
    let close = content + width;
    (bytes.get(close) == Some(&b'\'')).then_some((content, close, close + 1))
}

// 行頭の `fn` だけを見て、直前にある関数名を取る。
fn enclosing_fn_name(before: &str) -> Option<String> {
    before.lines().rev().find_map(|line| {
        let rest = line.trim_start().strip_prefix("fn ")?;
        Some(
            rest.chars()
                .take_while(|character| character.is_ascii_alphanumeric() || *character == '_')
                .collect::<String>(),
        )
    })
}

// `{` の位置から括弧の深さで対応する `}` を探し、その次の位置を返す。
fn payload_block_end(code: &[u8], open: usize) -> Option<usize> {
    let mut depth = 0usize;
    for (index, &byte) in code.iter().enumerate().skip(open) {
        if byte == b'{' {
            depth += 1;
        } else if byte == b'}' {
            depth -= 1;
            if depth == 0 {
                return Some(index + 1);
            }
        }
    }
    None
}

#[test]
fn chronicle_lists_optional_surface_default_has_two_known_none_sites() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let needle = concat!("ListResumableRunsPay", "load {");
    let mut files = Vec::new();
    for directory in [root.join("src"), root.join("tests")] {
        rust_files(&directory, &mut files);
    }

    let mut none_sites = Vec::new();
    for path in files {
        let source = fs::read_to_string(&path).expect("read Rust source");
        let code = code_only(&source);
        for (offset, _) in code.match_indices(needle) {
            let open = offset + needle.len() - 1;
            let end = payload_block_end(code.as_bytes(), open).expect("payload block end");
            if code[offset..end].contains("surface_path_id: None") {
                let function = enclosing_fn_name(&code[..offset]).expect("enclosing function");
                none_sites.push((path.strip_prefix(&root).unwrap().to_owned(), function));
            }
        }
    }
    none_sites.sort();
    assert_eq!(
        none_sites,
        vec![
            (
                PathBuf::from("src/narrative_extraction/repository.rs"),
                "list_resumable_runs_orders_mixed_legacy_and_rfc3339_instants".to_string(),
            ),
            (
                PathBuf::from("tests/narrative_extraction.rs"),
                "chronicle_lists_surface_filter_and_unfiltered_compatibility".to_string(),
            ),
        ]
    );
}
