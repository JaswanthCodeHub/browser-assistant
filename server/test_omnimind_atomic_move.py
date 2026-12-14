"""Windows no-replace publication checks, without a shared vault."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sys
import tempfile
import unittest
from omnimind_atomic_move import move_exclusive


@unittest.skipUnless(sys.platform == 'win32', 'Windows no-replace rename semantics')
class AtomicMoveTests(unittest.TestCase):
    def setUp(self):
        # App-container TEMP may use a virtual volume that rejects rename.
        self.base = Path(__file__).resolve().parents[1] / '.cache' / 'atomic-move-tests'
        self.base.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=self.base)
        self.addCleanup(self.temp.cleanup)
        self.folder = Path(self.temp.name)

    def test_concurrent_publish_has_one_complete_winner_and_preserves_loser(self):
        target = self.folder / 'note.md'
        sources = [self.folder / f'note.md.{i}.tmp' for i in range(2)]
        for i, source in enumerate(sources): source.write_text(str(i) * 65536)
        def publish(source):
            try: move_exclusive(str(source), str(target)); return 'won'
            except FileExistsError: return 'exists'
        with ThreadPoolExecutor(2) as pool: results = list(pool.map(publish, sources))
        self.assertCountEqual(results, ['won', 'exists'])
        self.assertIn(target.read_text(), ['0' * 65536, '1' * 65536])
        self.assertEqual(sum(p.exists() for p in sources), 1)

    def test_existing_target_is_never_replaced_and_invalid_paths_fail(self):
        target = self.folder / 'note.md'; target.write_text('original')
        source = self.folder / 'note.md.new.tmp'; source.write_text('replacement')
        with self.assertRaises(FileExistsError): move_exclusive(str(source), str(target))
        self.assertEqual(target.read_text(), 'original'); self.assertTrue(source.exists())
        with self.assertRaises(ValueError): move_exclusive('relative.tmp', str(target))
        with self.assertRaises(ValueError): move_exclusive(str(source), str(self.base / 'note.md'))
