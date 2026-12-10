import json


def seed_summary_document(value: str | None) -> str | None:
    if value is None or value == "":
        return value

    paragraphs = [
        {"type": "paragraph", "content": [{"type": "text", "text": line}]}
        if line else {"type": "paragraph"}
        for line in value.split("\n")
    ]
    return json.dumps({"type": "doc", "content": paragraphs}, ensure_ascii=False, separators=(",", ":"))
