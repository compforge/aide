/** Exact Topic selection supplied by an input adapter; it is not a resolved resource reference. */
export type TopicSelector =
  | { kind: "id"; id: string }
  | { kind: "key"; key: string };

/** @spec The selector determines affinity; the optional source-provided name only initializes presentation.
 * @link docs/personal/topic.md#topiclocator-能力
 */
export interface TopicLocation {
  selector: TopicSelector;
  name?: string;
}

/**
 * @spec Adapters derive optional Topic location information from parsed facts without I/O or resource creation.
 * An ID selects a Topic. A key selects a source whose Topics may require semantic routing.
 * Returning undefined leaves assignment to Route. Locators do not resolve roots or create Topics.
 * @link docs/personal/topic.md#topiclocator-能力
 */
export interface TopicLocator<T> {
  locate(input: T): TopicLocation | undefined;
}
