import unittest

from vision_images import bind_displayed_choice, displayed_single_choices, parse_labeled_choices


class LabeledChoiceTests(unittest.TestCase):
    def test_single_line_options_retain_existing_spacing_behavior(self):
        self.assertEqual(parse_labeled_choices('  first  \nB.\tsecond\nC.third'),
                         {'A': 'first  ', 'B': 'second', 'C': 'third'})

    def test_multiline_code_keeps_indentation_blank_lines_and_every_line(self):
        option_a = 'for i in range(2):\n    print(i)\n\nprint("done")'
        option_b = 'for i in range(1, 3):\n    print(i)\n\nprint("B. is a string")'
        self.assertEqual(parse_labeled_choices(' ' + option_a + '\nB. ' + option_b),
                         {'A': option_a, 'B': option_b})

    def test_multiline_options_are_bound_to_exact_displayed_text(self):
        question = ('Which program prints the requested output?\nQuestion format: select one answer.\n'
                    'A. for i in range(2):\n    print(i)\n'
                    'B. for i in range(1, 3):\n    print(i)')
        choices = displayed_single_choices(question)
        self.assertEqual(len(choices), 2)
        self.assertEqual(bind_displayed_choice('Option B: ' + choices['B'], choices, matrix_math=False), 'B')
        self.assertIsNone(bind_displayed_choice('Option A: ' + choices['B'], choices, matrix_math=False))

    def test_line_count_does_not_limit_number_of_code_lines(self):
        body = '\n'.join(f'    value_{index} = {index}' for index in range(50))
        choices = parse_labeled_choices(' def first():\n' + body + '\nB. def second():\n' + body)
        self.assertEqual(choices['A'], 'def first():\n' + body)
        self.assertEqual(choices['B'], 'def second():\n' + body)

    def test_sequential_labels_accept_up_to_twenty_six_options(self):
        rows = [f'{chr(ord("A") + index)}. answer {index}\ncontinuation {index}' for index in range(26)]
        choices = parse_labeled_choices('\n'.join(rows)[2:])
        self.assertEqual(len(choices), 26)
        self.assertEqual(choices['Z'], 'answer 25\ncontinuation 25')

    def test_duplicate_missing_out_of_order_and_lowercase_labels_are_rejected(self):
        for text in (' first\nA. duplicate\nB. second', ' first\nC. skipped',
                     ' first\nB. second\nD. skipped', ' first\nb. lowercase',
                     ' first\nB. second\na. duplicate', ' first\nB. second\nA. reversed'):
            with self.subTest(text=text):
                self.assertEqual(parse_labeled_choices(text), {})

    def test_empty_options_and_single_option_are_rejected(self):
        for text in ('', ' \nB. second', ' first', ' first\nB.', ' first\nB.  \t'):
            with self.subTest(text=text):
                self.assertEqual(parse_labeled_choices(text), {})

    def test_crlf_option_bodies_use_consistent_newlines(self):
        self.assertEqual(parse_labeled_choices(' first\r\n    next\r\nB. second\r\n    final\r\n'),
                         {'A': 'first\n    next', 'B': 'second\n    final'})
