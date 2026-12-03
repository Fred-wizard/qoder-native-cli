function historical(messages, prefix) {
  const images = [];
  const transcript = messages.map((message, index) => ({
    ...message,
    content: message.content.map((part, partIndex) => {
      if (part.type !== "image") return part;
      const label = `Historical image ${images.length / 2 + 1}: message ${index + 1}, role ${message.role}, block ${partIndex + 1}.`;
      images.push({ type: "text", text: label }, part);
      return { type: "text", text: `[${label} Image attached below.]` };
    }),
  }));
  return [
    { type: "text", text: prefix + JSON.stringify(transcript) },
    ...images,
  ];
}
export function promptContent(messages, fromHistory) {
  if (fromHistory)
    return historical(
      messages,
      "Continue using the caller's transcript below. Earlier actions are historical. Use the completed tool results as context.\n",
    );
  const last = messages.at(-1).content;
  return messages.length === 1
    ? last
    : [
        ...historical(
          messages.slice(0, -1),
          "Previous messages are historical context. Continue from the final user message.\n",
        ),
        ...last,
      ];
}
