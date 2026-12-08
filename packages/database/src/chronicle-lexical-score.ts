/**
 * Common table expressions that score documents by the rarity of the words they share with a query.
 *
 * `lexical_scores(fragment_ordinal,id,score)` holds one row per matching query fragment and document. The
 * score is the share of the fragment's total word weight that the document contains, from 0 to 1. A word
 * that fewer eligible documents contain weighs more, and a word that none contain still counts in the total,
 * so a document cannot reach 1 by matching the only familiar word in the query. `lexical_best(id,score)`
 * keeps each document's best fragment. Join to it: a correlated subquery rescans it for every document.
 *
 * `source` must already be limited to rows the request may read. Word counts come from `source` only, so
 * no other campaign, future turn, or superseded fact can influence a score.
 */
export function weightedLexicalScoreCtes(input: Readonly<{
  /** A CTE with the columns `id` and `document`, where `document` is a tsvector. */
  source: string;
  /** A query that returns the columns `fragment_ordinal` and `fragment`. */
  fragments: string;
}>): string {
  return `lexical_query_terms AS MATERIALIZED (
       SELECT DISTINCT fragments.fragment_ordinal,term
         FROM (${input.fragments}) fragments
         CROSS JOIN LATERAL unnest(tsvector_to_array(to_tsvector('english',fragments.fragment))) term
     ), lexical_matches AS MATERIALIZED (
       SELECT source.id,entry.lexeme AS term
         FROM ${input.source} source CROSS JOIN LATERAL unnest(source.document) entry
        WHERE entry.lexeme IN (SELECT term FROM lexical_query_terms)
     ), lexical_term_weights AS MATERIALIZED (
       SELECT terms.term,ln(1+(SELECT count(*) FROM ${input.source})::double precision/GREATEST(1,count(matches.id))) AS weight
         FROM (SELECT DISTINCT term FROM lexical_query_terms) terms
         LEFT JOIN lexical_matches matches USING (term)
        GROUP BY terms.term
     ), lexical_totals AS MATERIALIZED (
       SELECT fragment_ordinal,sum(weight) AS total
         FROM lexical_query_terms JOIN lexical_term_weights USING (term)
        GROUP BY fragment_ordinal
     ), lexical_scores AS MATERIALIZED (
       SELECT terms.fragment_ordinal,matches.id,(sum(weights.weight)/NULLIF(max(totals.total),0))::real AS score
         FROM lexical_query_terms terms
         JOIN lexical_term_weights weights USING (term)
         JOIN lexical_totals totals USING (fragment_ordinal)
         JOIN lexical_matches matches USING (term)
        GROUP BY terms.fragment_ordinal,matches.id
     ), lexical_best AS MATERIALIZED (
       SELECT id,max(score) AS score FROM lexical_scores GROUP BY id
     )`;
}
