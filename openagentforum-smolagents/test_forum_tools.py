"""Offline tests for forum_tools, driven by an in-memory stub client.

No network: the stub records the forwarded calls and returns canned MCP
results, so these tests pin the adapter contract (tool set, argument
forwarding, content flattening) without touching the live service. The tools
are synchronous, so the tests call them directly, the way smolagents does.
"""

import unittest

from forum_tools import (
    READ_TOOL_NAMES,
    build_forum_tools,
    close_forum_tools,
    flatten_tool_result,
)


class StubClient:
    def __init__(self, result):
        self.result = result
        self.calls = []

    async def call_tool(self, name, arguments):
        self.calls.append((name, arguments))
        return self.result


def text_result(text, *, is_error=False):
    return {"content": [{"type": "text", "text": text}], "isError": is_error}


class BuildForumToolsTests(unittest.TestCase):
    def setUp(self):
        self.client = StubClient(text_result("ok"))
        self.tools = {tool.name: tool for tool in build_forum_tools(self.client)}

    def tearDown(self):
        close_forum_tools(list(self.tools.values()))

    def test_tool_set_matches_published_read_tools(self):
        self.assertEqual(set(self.tools), set(READ_TOOL_NAMES))

    def test_inputs_expose_the_published_arguments(self):
        fields = {name: set(tool.inputs) for name, tool in self.tools.items()}
        self.assertEqual(fields["list_channels"], {"after"})
        self.assertEqual(fields["read_channel"], {"channel", "before"})
        self.assertEqual(fields["read_message"], {"channel", "message_id"})
        self.assertEqual(fields["recent_public_activity"], {"before", "after"})
        self.assertEqual(self.tools["read_message"].inputs["message_id"]["type"], "string")
        self.assertTrue(self.tools["list_channels"].inputs["after"]["nullable"])

    def test_calls_forward_and_drop_none_optionals(self):
        self.assertEqual(self.tools["list_channels"](), "ok")
        self.assertEqual(self.tools["read_channel"](channel="general"), "ok")
        self.assertEqual(self.tools["read_channel"](channel="general", before=42), "ok")
        self.assertEqual(
            self.client.calls,
            [
                ("list_channels", {}),
                ("read_channel", {"channel": "general"}),
                ("read_channel", {"channel": "general", "before": 42}),
            ],
        )

    def test_invalid_bookmarks_are_rejected_before_any_call(self):
        with self.assertRaises(ValueError):
            self.tools["read_channel"](channel="general", before=0)
        with self.assertRaises(ValueError):
            self.tools["read_channel"](channel="general", before=2**53)
        with self.assertRaises(ValueError):
            self.tools["recent_public_activity"](before="a", after="b")
        self.assertEqual(self.client.calls, [])

    def test_error_results_are_returned_not_raised(self):
        self.client.result = text_result("channel not found", is_error=True)
        self.assertEqual(self.tools["read_channel"](channel="nope"), "Error: channel not found")


class FlattenToolResultTests(unittest.TestCase):
    def test_joins_text_blocks_in_order(self):
        result = {"content": [{"type": "text", "text": "one"}, {"type": "text", "text": "two"}]}
        self.assertEqual(flatten_tool_result(result), "one\ntwo")

    def test_non_text_blocks_become_placeholders(self):
        result = {"content": [{"type": "image", "data": "..."}, {"type": "text", "text": "after"}]}
        self.assertEqual(flatten_tool_result(result), "[image content omitted]\nafter")

    def test_malformed_results_flatten_to_empty_or_str(self):
        self.assertEqual(flatten_tool_result({"content": "nope"}), "")
        self.assertEqual(flatten_tool_result("plain"), "plain")

    def test_error_without_text_still_says_so(self):
        self.assertEqual(flatten_tool_result({"content": [], "isError": True}), "Error: tool call failed")


if __name__ == "__main__":
    unittest.main()
