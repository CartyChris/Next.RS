# Turns the model's probabilities into a ranked label list, highest first (ties keep label order).


def rank(probs, labels, top=None):
    if len(probs) != len(labels):
        raise ValueError("model returned %d scores for %d labels" % (len(probs), len(labels)))
    for p in probs:
        if not isinstance(p, (int, float)) or p != p or p < 0 or p > 1:
            raise ValueError("probability out of range: %r" % (p,))
    total = sum(probs)
    if abs(total - 1.0) > 1e-3:
        raise ValueError("probabilities sum to %f, not 1" % total)
    order = sorted(range(len(probs)), key=lambda i: (-probs[i], i))
    if top is not None:
        order = order[: int(top)]
    return [{"label": labels[i], "p": probs[i]} for i in order]
