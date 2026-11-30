//
//  SafariWebExtensionHandler.swift
//  Safari Harness Extension
//
//  Created by Aktan Azat on 9/25/26.
//

import SafariServices

class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {

    func beginRequest(with context: NSExtensionContext) {
        context.completeRequest(returningItems: [], completionHandler: nil)
    }

}
