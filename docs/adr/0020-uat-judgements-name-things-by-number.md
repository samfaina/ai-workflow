# A UAT judgement names what it answers by the number its prompt gives, never by copying its text

The UAT driver checks every reply of a judgement call, the ask, reply and grade judgements, before it acts on it, and asks once more when it refuses one. Three times a check that matched copied text refused a reply that was right: the ask judgement miscopied a question's text, a drift answer quoted the agent's recommendation without its Markdown marks (#292), and the grade gave back a `judge` criterion with its placeholder filled in, so two Pass grades were refused and the step was recorded as Not proven (#330). A model rewords, fixes and fills in what it copies, and a retry fixes only what the refusal names. Each time the fix was local, and the next judgement made the same mistake.

**A judgement names each thing it answers by a number its prompt gives it.** The prompt numbers what the reply must refer to, and the check matches the numbers: a question of an `AskUserQuestion` call by its index in the call, an `answers` entry by its index, a `turns` entry by its number, the check that expects a stop point by its index, and a `judge` criterion by its place among the case's `judge` assertions. Whatever text the reply gives beside a number is not checked, and what the driver records is the case's own text, looked up by the number. A refusal names every wrong or missing number at once, each with the text it stands for, so that the one retry can fix them all and a reader of the review sees what each number meant.

**Copied text is checked only where nothing can be numbered.** A drift answer in prose takes the answer the agent recommended, which exists only in the agent's free prose: the driver cannot number it before the reply quotes it. That check compares text with whitespace and inline Markdown marks dropped (#292), and is the one exception today. A new check that compares copied text says, beside it, why the thing it checks cannot be numbered.

## Considered Options

- **Match copied text more loosely**, as #292 did for quotes: rejected as the rule. Each looser match covers the rewording seen last, and the next one, such as a placeholder filled in, still fails.
- **Forbid what tempts a rewording in the case files**, such as a placeholder in a `judge` criterion (#329): kept for the reader's sake, since nobody can tell what a placeholder stands for, but not relied on. A grader rewords plain text too.
- **Stored ids in the case files**: rejected. The number is derived from the case's order, so a case author writes nothing extra and no id can go stale.

## Consequences

- A prompt lists what the reply must refer to, numbered, and the rules say to name each by its number.
- Changing the order of a case's `judge` criteria changes their numbers. Grades are checked against the case as it is when they are given, and recorded under its text, so a recorded result never holds a number.
- A judgement added to the driver numbers what its reply refers to from the start.
