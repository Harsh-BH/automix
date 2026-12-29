"""Hindi and Punjabi lyrics come out the way people type them."""
from roman import roman


def test_reads_like_a_text_message():
    for line, want in {
        "तूने प्यार से देखा": "Tune pyaar se dekha", "लड़की नहीं करना चाहती": "Ladki nahin karna chaahti", "मैंने कहा, समझना ज़रूरी है": "Maine kaha, samajhna zaroori hai",
        "आँखों में ज़िंदगी, हम आए": "Aankhon mein zindagi, hum aaye", "बजने दो, ज्ञान मंत्र": "Bajne do, gyaan mantra", "Party में जाऊँगा २ बार।": "Party mein jaaunga 2 baar",
        "ਤੈਨੂੰ ਕਾਲ਼ਾ ਚਸ਼ਮਾ ਜੱਚਦਾ": "Tainu kaala chashma jacchda", "ਰਹਿੰਦੀ ਕੁੜੀਏ, ਮੁੱਖੜੇ ਗੱਲ": "Rehndi kudiye, mukkhde gall",
    }.items():
        assert roman(line) == want, (roman(line), want)
    assert roman("Oh, my God!") is None and roman("") is None and roman("♪") is None


if __name__ == "__main__":
    test_reads_like_a_text_message()
    print("ok test_reads_like_a_text_message")
